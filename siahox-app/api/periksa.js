// POST /api/periksa : menerima kiriman warga, menganalisis, menyimpan, mengembalikan hasil.
import { sb, hitung, samarkan, ambilTautan, susunTugas, analisis, kataCari } from "../lib/siahox.js";

const MIME = ["image/jpeg", "image/png", "image/webp"];

// ---------- data hoaks Komdigi, ditelusuri langsung untuk setiap kiriman ----------
const KOMDIGI = "https://web.komdigi.go.id/api/v1/contents/category/berita-hoaks";

function teksHtml(h) {
  return String(h || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}

async function ambilKomdigi(keyword, n) {
  try {
    const r = await fetch(KOMDIGI + "?perPage=" + n + "&page=1&keyword=" + encodeURIComponent(keyword), {
      headers: { Accept: "application/json", "User-Agent": "SIAHOX/1.0 (pemeriksa informasi Kota Ambon)" },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) { console.warn("komdigi menjawab", r.status); return []; }
    const j = await r.json();
    return ((j.response && j.response.data) || []).map((x) => ({
      id: "KD-" + x.id,
      kategori: "Hoaks",
      sumber: "Komdigi",
      hoaks: String(x.title || "").replace(/^\d+\.\s*/, "").replace(/^\[HOAKS\]\s*/i, "").slice(0, 300),
      fakta: teksHtml(x.body).replace(/^Penjelasan\s*:\s*/i, "").slice(0, 700),
      sumber_url: x.slug ? "https://www.komdigi.go.id/berita/berita-hoaks/detail/" + x.slug : null,
      tanggal_sumber: String(x.published_at || "").slice(0, 10) || null,
    }));
  } catch (e) { console.warn("komdigi gagal:", e.message); return []; }
}

// Mengambil hoaks terbaru ditambah hasil pencarian tiap kata cari, lalu membuang yang kembar.
async function cariKomdigi(kata) {
  const k = [...new Set((Array.isArray(kata) ? kata : []).map((s) => String(s || "").trim()).filter((s) => s.length >= 3 && s.length <= 40))].slice(0, 5);
  const hasil = await Promise.all([ambilKomdigi("", 20), ...k.map((s) => ambilKomdigi(s, 12))]);
  const unik = new Map();
  for (const e of hasil.flat()) if (!unik.has(e.id)) unik.set(e.id, e);
  return { kata: k, entri: [...unik.values()] };
}

// Memilih entri data resmi yang paling mirip dengan kiriman, supaya AI hanya membandingkan kandidat yang relevan.
function saring(klar, teks, n) {
  const kata = [...new Set(String(teks || "").toLowerCase().match(/[a-z0-9]{4,}/g) || [])].slice(0, 400);
  if (kata.length < 3) return klar.slice(0, n);
  return klar
    .map((k, i) => { const t = (k.hoaks + " " + k.fakta).toLowerCase(); let s = 0; for (const w of kata) if (t.includes(w)) s++; return { k, s, i }; })
    .sort((a, b) => b.s - a.s || a.i - b.i).slice(0, n).map((x) => x.k);
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ galat: "Gunakan metode POST." });
  let b;
  try { b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}; }
  catch { return res.status(400).json({ galat: "Kiriman tidak terbaca." }); }

  const jenis = String(b.jenis || "");
  if (!["foto", "link", "wa"].includes(jenis)) return res.status(400).json({ galat: "Jenis kiriman tidak dikenal." });
  if (b.setuju !== true) return res.status(400).json({ galat: "Centang persetujuan lebih dulu." });

  const teks = samarkan(String(b.teks || "").trim().slice(0, 6000));
  const konteks = samarkan(String(b.konteks || "").trim().slice(0, 1000));
  const url = String(b.url || "").trim().slice(0, 600);
  let gambar = null;
  if (b.gambar && b.gambar.data) {
    if (!MIME.includes(b.gambar.mime) || typeof b.gambar.data !== "string" || b.gambar.data.length > 5500000 || !/^[A-Za-z0-9+/=]+$/.test(b.gambar.data))
      return res.status(400).json({ galat: "Gambar tidak didukung atau terlalu besar." });
    gambar = { mime: b.gambar.mime, data: b.gambar.data };
  }
  if (jenis === "foto" && !gambar) return res.status(400).json({ galat: "Pilih foto lebih dulu." });
  if (jenis === "link" && !url && !teks) return res.status(400).json({ galat: "Isi alamat tautan atau tempel isi beritanya." });
  if (jenis === "wa" && !teks && !gambar) return res.status(400).json({ galat: "Tempel isi pesan atau unggah tangkapan layarnya." });

  try {
    // Batas pemakaian per jam, untuk melindungi kuota AI.
    const batas = Number(process.env.BATAS_PER_JAM || 200);
    try {
      const sejak = new Date(Date.now() - 3600000).toISOString();
      const r = await sb(`/rest/v1/aduan?select=id&dibuat=gte.${encodeURIComponent(sejak)}`, { headers: { Prefer: "count=exact", Range: "0-0" }, raw: true });
      const n = Number(((r.headers.get("content-range") || "").split("/")[1]) || 0);
      if (n >= batas) return res.status(429).json({ galat: "Layanan sedang ramai. Coba lagi beberapa saat lagi." });
    } catch (e) { console.warn("hitung batas dilewati:", e.message); }

    // Batas pemakaian per bulan (kalender WIT), untuk menjaga anggaran AI. 0 = tanpa batas.
    const batasBulan = Number(process.env.BATAS_PER_BULAN ?? 250);
    if (batasBulan > 0) {
      try {
        const kini = new Date(Date.now() + 9 * 3600000);
        const awal = new Date(Date.UTC(kini.getUTCFullYear(), kini.getUTCMonth(), 1) - 9 * 3600000).toISOString();
        const r = await sb(`/rest/v1/aduan?select=id&dibuat=gte.${encodeURIComponent(awal)}`, { headers: { Prefer: "count=exact", Range: "0-0" }, raw: true });
        const n = Number(((r.headers.get("content-range") || "").split("/")[1]) || 0);
        if (n >= batasBulan) return res.status(429).json({ galat: "Kuota pemeriksaan bulan ini sudah habis. Silakan coba lagi bulan depan atau hubungi Diskominfo Kota Ambon." });
      } catch (e) { console.warn("hitung batas bulanan dilewati:", e.message); }
    }

    let klar = [];
    try {
      klar = (await sb("/rest/v1/klarifikasi?select=id,kategori,hoaks,fakta,sumber_url,sumber,tanggal_sumber&terbit=eq.true&order=dibuat.desc&limit=500")) || [];
    } catch (e) { console.warn("klarifikasi tidak terambil:", e.message); }

    const tautan = jenis === "link" && url ? await ambilTautan(url) : null;
    const tugas = susunTugas({ jenis, teks, konteks, url, tautan, adaGambar: !!gambar });
    let awal = { klaim: [], kata_cari: [] }, komdigi = { kata: [], entri: [] };
    // Dimatikan secara bawaan: server Komdigi menolak permintaan dari server ini (403). Nyalakan dengan KOMDIGI_LANGSUNG=1 setelah ada izin resmi.
    if (process.env.KOMDIGI_LANGSUNG === "1") {
      awal = (await kataCari({ tugas, gambar })) || awal;
      komdigi = await cariKomdigi(awal.kata_cari);
    }
    const semua = [...klar, ...komdigi.entri];
    const teksSaring = [teks, konteks, tautan && tautan.judul, tautan && tautan.teks, ...(Array.isArray(awal.klaim) ? awal.klaim : []), ...komdigi.kata].filter(Boolean).join(" ");
    const { d, rujukan, penyedia, temuan } = await analisis({ tugas, klar: saring(semua, teksSaring, 40), gambar });

    // Klarifikasi yang disebut AI harus benar-benar ada di daftar.
    const kc = d.klarifikasi_cocok || {};
    const cocok = semua.find((k) => k.id === kc.id) || null;
    if (!cocok) {
      d.klarifikasi_cocok = { id: null, hubungan: "tidak_ada" };
      if (d.komponen && d.komponen.sumber_resmi) d.komponen.sumber_resmi.skor = null;
    }
    const h = hitung(d, jenis === "foto");

    // Simpan (jika gagal, hasil tetap dikembalikan ke warga).
    let id = null, tersimpan = false;
    try {
      let berkas = null;
      if (gambar) {
        berkas = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${gambar.mime.split("/")[1]}`;
        await sb(`/storage/v1/object/kiriman/${berkas}`, { method: "POST", body: new Uint8Array(Buffer.from(gambar.data, "base64")), headers: { "Content-Type": gambar.mime }, raw: true });
      }
      const baris = await sb("/rest/v1/aduan", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: {
          jenis, isi: [konteks, teks].filter(Boolean).join("\n\n") || null, url: url || null, berkas,
          kategori: String(d.kategori || "lainnya").slice(0, 40), skor: h.total, label: h.label, keyakinan: h.yakin,
          hasil: { d, h, cocok, temuan: temuan || null, komdigi: { kata: komdigi.kata, jumlah: komdigi.entri.length } }, rujukan, penyedia, klarifikasi_id: cocok && !String(cocok.id).startsWith("KD-") ? cocok.id : null,
          status: h.tinjau.length ? "perlu_ditinjau" : "otomatis",
        },
      });
      id = baris && baris[0] ? baris[0].id : null; tersimpan = true;
    } catch (e) { console.error("gagal menyimpan aduan:", e.message); }

    return res.status(200).json({
      id, tersimpan, d, h, klarifikasi: cocok, rujukan, temuan: temuan || null, komdigi: { kata: komdigi.kata, jumlah: komdigi.entri.length },
      tautan: tautan ? { host: tautan.host, terbaca: tautan.terbaca, galat: tautan.galat || null } : null,
    });
  } catch (e) {
    console.error("periksa gagal:", e.message);
    return res.status(502).json({ galat: "Pemeriksaan belum berhasil. Coba lagi sebentar lagi.", rinci: process.env.SIAHOX_DEBUG === "1" ? e.message : undefined });
  }
}
