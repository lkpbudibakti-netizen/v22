import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { processAdministrationOrder, type AdministrationOrderInput } from './administrationOrderProcessor';
import { traceAdministrationOrder, type OrderStage } from './administrationOrderTrace';

type Customer = AdministrationOrderInput['customer'];
const maxZipBytes = 8 * 1024 * 1024;
const json = express.json({ limit: '12mb', inflate: false });
const teacherStatuses = new Set(['PNS', 'PPPK', 'Guru Tetap Yayasan (GTY)', 'Guru Tidak Tetap (GTT) / Honorer', 'Lainnya']);
const digest = (value: string) => createHash('sha256').update(value).digest();

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Identitas pelanggan harus berupa objek.');
  return value as Record<string, unknown>;
}

function field(value: unknown, path: string, required = true): string {
  if (typeof value !== 'string' || value.length > 500 || /[\u0000-\u001f\u007f]/.test(value) || (required && !value.trim())) {
    throw new Error('Nilai tidak valid untuk ' + path + '.');
  }
  return value.trim();
}

function parseCustomer(value: unknown): Customer {
  const input = record(value);
  const teacher = record(input.teacher);
  const school = record(input.school);
  const documentDate = field(input.documentDate, 'customer.documentDate');
  const date = new Date(documentDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(documentDate) || Number.isNaN(date.valueOf()) ||
      date.toISOString().slice(0, 10) !== documentDate || documentDate.startsWith('0000')) {
    throw new Error('customer.documentDate harus berupa tanggal kalender YYYY-MM-DD.');
  }
  const status = field(teacher.status, 'customer.teacher.status');
  if (!teacherStatuses.has(status)) throw new Error('Status guru tidak valid.');
  return {
    documentDate,
    teacher: {
      name: field(teacher.name, 'customer.teacher.name'),
      nip: field(teacher.nip, 'customer.teacher.nip', false),
      nuptk: teacher.nuptk === undefined ? undefined : field(teacher.nuptk, 'customer.teacher.nuptk', false),
      status: status as Customer['teacher']['status'],
    },
    school: {
      name: field(school.name, 'customer.school.name'),
      npsn: field(school.npsn, 'customer.school.npsn'),
      address: field(school.address, 'customer.school.address'),
      village: field(school.village, 'customer.school.village'),
      district: field(school.district, 'customer.school.district'),
      regency: field(school.regency, 'customer.school.regency'),
      province: field(school.province, 'customer.school.province'),
      principalName: field(school.principalName, 'customer.school.principalName'),
      principalNip: field(school.principalNip, 'customer.school.principalNip', false),
    },
  };
}

export function registerAdministrationOrderRoute(app: express.Express) {
  app.post('/api/internal/administration-orders/process', (req, res) => {
    const suppliedId = req.get('X-Request-ID');
    const requestId = suppliedId && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(suppliedId)
      ? suppliedId : randomUUID();
    res.set('X-Request-ID', requestId).set('Cache-Control', 'no-store');
    const trace = traceAdministrationOrder(req, res, requestId);
    const fail = (status: number, stage: OrderStage, code: string, message: string,
      validation?: Extract<Awaited<ReturnType<typeof processAdministrationOrder>>, { success: false }>['validation']) => {
      trace.respond(code);
      if (res.destroyed || res.headersSent) return;
      res.status(status).type('application/json').json({ success: false, requestId, stage, code, message, error: message, retryable: false, validation });
    };
    const invalid = (status: number, code: string, message: string) => fail(status, 'REQUEST_VALIDATION', code, message);

    const secret = process.env.V22_ORDER_PROCESSOR_TOKEN?.trim();
    if (!secret) return invalid(503, 'PROCESSOR_NOT_CONFIGURED', 'Endpoint pesanan belum dikonfigurasi.');
    const token = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') || '')?.[1];
    if (!token || !timingSafeEqual(digest(token), digest(secret))) {
      res.set('WWW-Authenticate', 'Bearer');
      return invalid(401, 'INVALID_TOKEN', 'Token tidak valid.');
    }
    if (!req.is('application/json')) return invalid(415, 'UNSUPPORTED_MEDIA_TYPE', 'Gunakan Content-Type application/json.');

    json(req, res, (error?: { status?: number }) => {
      if (error) {
        if (error.status === 413) return invalid(413, 'REQUEST_TOO_LARGE', 'Request melebihi batas 12 MiB.');
        if (error.status === 415) return invalid(415, 'UNSUPPORTED_ENCODING', 'Encoding atau charset request tidak didukung.');
        return invalid(400, 'INVALID_JSON', 'Body JSON tidak valid.');
      }
      void processOrder();
    });

    async function processOrder() {
      let input: AdministrationOrderInput;
      try {
        const body = record(req.body);
        const encoded = body.projectZipBase64;
        if (typeof encoded !== 'string' || !encoded.length) throw new Error('projectZipBase64 wajib diisi.');
        if (encoded.length > Math.ceil(maxZipBytes / 3) * 4) {
          return invalid(413, 'PROJECT_ZIP_TOO_LARGE', 'ZIP melebihi batas 8 MiB.');
        }
        const project = Buffer.from(encoded, 'base64');
        if (project.toString('base64') !== encoded) throw new Error('projectZipBase64 harus berupa Base64 standar.');
        if (project.length > maxZipBytes) return invalid(413, 'PROJECT_ZIP_TOO_LARGE', 'ZIP melebihi batas 8 MiB.');
        const packageScope = body.packageScope;
        if (packageScope !== undefined && packageScope !== 'complete' && packageScope !== 'core') {
          throw new Error('packageScope harus complete atau core.');
        }
        input = { project, customer: parseCustomer(body.customer),
          packageScope: packageScope === 'core' || packageScope === 'complete' ? packageScope : undefined };
      } catch (error) {
        return invalid(400, 'INVALID_ORDER_INPUT', (error as Error).message);
      }

      try {
        const result = await processAdministrationOrder(input, trace);
        if (result.success === false) {
          return fail(result.status, result.stage, result.code, result.message, result.validation);
        }
        trace.respond();
        if (!res.destroyed) res.attachment(result.fileName).type('application/zip').send(Buffer.from(result.zip));
      } catch {
        const stage = trace.stage;
        if (!res.headersSent) res.removeHeader('Content-Disposition');
        fail(500, stage, stage + '_FAILED', 'V22 gagal menyiapkan respons pesanan.');
        if (res.headersSent && !res.writableEnded) res.destroy();
      }
    }
  });
}
