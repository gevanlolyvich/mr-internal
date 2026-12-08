const fs = require('fs');
const path = require('path');
const ApiError = require('../../utils/ApiError');

// Direktori lama (legacy) untuk kompatibilitas baca/hapus dokumen yang
// tersimpan sebelum migrasi ke object storage. Tidak dipakai untuk upload
// di Vercel.
const UPLOAD_ROOT = path.join(__dirname, '..', '..', '..', 'uploads', 'risk-registers');

const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN;
const blobEnabled = () => Boolean(blobToken());
const onServerless = () => Boolean(process.env.VERCEL);

let sdk = null;
const blobSdk = () => {
  if (!sdk) sdk = require('@vercel/blob');
  return sdk;
};

const localDir = (registerId) => path.join(UPLOAD_ROOT, String(registerId));

/**
 * Simpan file ke object storage (Vercel Blob bila token tersedia).
 * Fallback ke disk lokal HANYA untuk development (bukan di Vercel) agar
 * `npm run dev` tanpa token tetap bisa mengunggah dokumen.
 * Di Vercel tanpa token, upload ditolak agar tidak menulis ke /var/task.
 */
const persistFiles = async (registerId, files) => {
  const persisted = [];
  try {
    for (const f of files) {
      if (blobEnabled()) {
        const { put } = blobSdk();
        const blob = await put(f.pathname, f.buffer, {
          access: 'public',
          contentType: f.mimetype || 'application/octet-stream',
          addRandomSuffix: false,
          token: blobToken(),
        });
        persisted.push({
          docId: f.docId,
          originalname: f.originalname,
          mimetype: f.mimetype,
          size: f.size,
          storage_name: f.pathname,
          storage_url: blob.url,
        });
      } else if (onServerless()) {
        throw new ApiError(
          500,
          'Penyimpanan dokumen belum dikonfigurasi. Set environment variable BLOB_READ_WRITE_TOKEN di Vercel.'
        );
      } else {
        const dir = localDir(registerId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, f.storageName), f.buffer);
        persisted.push({
          docId: f.docId,
          originalname: f.originalname,
          mimetype: f.mimetype,
          size: f.size,
          storage_name: f.storageName,
          storage_url: null,
        });
      }
    }
    return persisted;
  } catch (err) {
    await removeMany(registerId, persisted);
    throw err;
  }
};

/** Hapus satu objek dari storage (Blob bila ada URL, jika tidak file lokal legacy). */
const removeStored = async (registerId, doc) => {
  try {
    if (doc.storage_url && blobEnabled()) {
      const { del } = blobSdk();
      await del(doc.storage_url, { token: blobToken() });
      return;
    }
    if (doc.storage_name && !/^https?:\/\//i.test(String(doc.storage_name))) {
      const filePath = path.join(localDir(registerId), path.basename(doc.storage_name));
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  } catch {
    /* abaikan: objek sudah tidak ada atau gagal dihapus */
  }
};

const removeMany = async (registerId, docs) => {
  await Promise.allSettled((docs || []).map((d) => removeStored(registerId, d)));
};

/**
 * Tentukan sumber dokumen: object storage (blob) atau file lokal legacy.
 */
const resolveDocument = (registerId, doc) => {
  if (doc.storage_url) return { kind: 'blob', url: doc.storage_url };
  if (doc.storage_name) {
    const filePath = path.join(localDir(registerId), path.basename(doc.storage_name));
    if (fs.existsSync(filePath)) return { kind: 'local', filePath };
  }
  throw ApiError.notFound('File dokumen tidak ditemukan di server');
};

/** Ambil isi dokumen dari Blob (dipakai untuk streaming balik ke client). */
const fetchBlob = async (url) => {
  const resp = await fetch(url);
  if (!resp.ok) throw ApiError.notFound('File dokumen tidak ditemukan di penyimpanan');
  const arrayBuffer = await resp.arrayBuffer();
  return Buffer.from(arrayBuffer);
};

/** Baca isi dokumen dari sumbernya (Blob atau file lokal legacy). */
const readDocument = async (registerId, doc) => {
  const source = resolveDocument(registerId, doc);
  if (source.kind === 'local') return fs.readFileSync(source.filePath);
  return fetchBlob(source.url);
};

module.exports = {
  UPLOAD_ROOT,
  blobEnabled,
  persistFiles,
  removeStored,
  removeMany,
  resolveDocument,
  fetchBlob,
  readDocument,
};
