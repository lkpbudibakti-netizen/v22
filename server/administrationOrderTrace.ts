import type { Request, Response } from 'express';
import { performance } from 'node:perf_hooks';

export type ProcessingStage = 'IMPORT' | 'IDENTITY_PREPARATION' | 'DOCUMENT_GENERATION' | 'ZIP_VALIDATION';
export type OrderStage = 'REQUEST_VALIDATION' | ProcessingStage | 'RESPONSE';

export interface OrderProcessingObserver {
  start(stage: ProcessingStage): void;
  progress(current: number, total: number, title: string): void;
}

export function traceAdministrationOrder(req: Request, res: Response, requestId: string) {
  const startedAt = performance.now();
  const elapsed = (since: number) => Math.round(performance.now() - since);
  let stage: OrderStage = 'REQUEST_VALIDATION';
  let stageStartedAt = startedAt;
  let documentStartedAt: number | undefined;
  let processing = false;
  let disconnected = false;
  let responseError: string | undefined;

  const log = (event: string, fields: Record<string, unknown>) => {
    console.info(JSON.stringify({ event, requestId, timestamp: new Date().toISOString(), ...fields }));
  };
  const logStage = (status: 'STARTED' | 'COMPLETED' | 'FAILED', code?: string) =>
    log('order.stage', { stage, status, durationMs: status === 'STARTED' ? 0 : elapsed(stageStartedAt), code });
  const transition = (next: OrderStage, code?: string) => {
    logStage(code ? 'FAILED' : 'COMPLETED', code);
    stage = next;
    stageStartedAt = performance.now();
    logStage('STARTED');
  };
  const disconnect = () => {
    if (disconnected || res.writableFinished) return;
    disconnected = true;
    log('order.disconnected', { stage, durationMs: elapsed(startedAt), requestRead: req.complete,
      httpStatus: res.headersSent ? res.statusCode : null, responseFinished: false, processing });
    if (stage === 'RESPONSE') logStage('FAILED', 'CLIENT_DISCONNECTED');
  };

  log('order.started', { method: req.method });
  logStage('STARTED');
  req.once('aborted', disconnect);
  res.once('close', disconnect);
  res.once('finish', () => {
    if (stage === 'RESPONSE') logStage(responseError ? 'FAILED' : 'COMPLETED', responseError);
    log('order.finished', { httpStatus: res.statusCode, durationMs: elapsed(startedAt) });
  });

  return {
    get stage() { return stage; },
    start(next: ProcessingStage) {
      processing = true;
      transition(next);
    },
    progress(current: number, total: number, title: string) {
      log('order.document.progress', { stage, current, total, format: title.startsWith('PDF:') ? 'pdf' : 'docx',
        sincePreviousStartMs: documentStartedAt === undefined ? undefined : elapsed(documentStartedAt) });
      documentStartedAt = performance.now();
    },
    respond(code?: string) {
      if (processing) log('order.processing.finished', { stage, code, durationMs: elapsed(startedAt), disconnected });
      processing = false;
      if (stage === 'RESPONSE') {
        responseError = code;
        return;
      }
      transition('RESPONSE', code);
      if (disconnected) logStage('FAILED', 'CLIENT_DISCONNECTED');
    },
  };
}
