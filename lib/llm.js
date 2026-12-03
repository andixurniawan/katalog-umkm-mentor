// Pemanggil LLM bersama (deskripsi produk US-14 dan tanya jawab US-50). Hanya dipanggil dari server;
// kunci tidak pernah ke browser.
//
// Penyedia (dipilih dari environment variable):
//  1. Gateway kompatibel OpenAI (contoh 9router): LLM_BASE_URL + LLM_API_KEY (+ LLM_MODEL, bawaan "gemini")
//  2. Gemini API langsung: GEMINI_API_KEY (atau GOOGLE_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY) + GEMINI_MODEL
// Jika keduanya terisi, gateway dicoba dulu; bila gagal (model hilang, kredit habis, 5xx, timeout)
// otomatis dilanjutkan ke Gemini langsung.

const BATAS_WAKTU_BAWAAN_MS = 25_000;
// Model Gemini langsung diambil dari GEMINI_MODEL (boleh beberapa, dipisah koma; dicoba berurutan).
// Bila kosong, dipakai daftar bawaan. gemini-2.0/2.5-flash sudah ditutup Google untuk pengguna baru.
const MODEL_GEMINI_BAWAAN = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

function modelGeminiLangsung() {
  const daftar = (process.env.GEMINI_MODEL || "")
    .split(",")
    .map((m) => m.trim().replace(/^models\//, ""))
    .filter(Boolean);
  return daftar.length ? daftar : MODEL_GEMINI_BAWAAN;
}
// Waktu maksimum gateway bila masih ada Gemini langsung sebagai cadangan.
const BATAS_GATEWAY_DENGAN_CADANGAN_MS = 12_000;

// Sebagian gateway membalas dengan content-type text/event-stream walau stream tidak diminta:
// satu objek JSON diikuti "data: [DONE]". Ambil objek JSON pertama saja.
async function bacaJson(response) {
  const teks = (await response.text()).trim().replace(/^data:\s*/, "");
  try {
    return JSON.parse(teks);
  } catch {
    const akhir = teks.indexOf("\n");
    return JSON.parse(akhir === -1 ? teks : teks.slice(0, akhir));
  }
}

function rapikan(teks) {
  return teks?.trim().replace(/^["“]+|["”]+$/g, "").trim() || "";
}

async function lewatGateway({ baseUrl, apiKey, model }, { system, user, maxTokens, temperature, batasWaktuMs }) {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const messages = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }];
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, stream: false, messages, temperature, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(batasWaktuMs),
  });

  if (!response.ok) {
    const err = await bacaJson(response).catch(() => null);
    const pesan = err?.error?.message || err?.message || `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Kunci API LLM ditolak (${pesan}).`);
    }
    throw new Error(pesan);
  }

  const data = await bacaJson(response);
  const pilihan = data?.choices?.[0];
  const teks = rapikan(pilihan?.message?.content);
  // Model "thinking" bisa menghabiskan max_tokens untuk berpikir sehingga content kosong.
  if (!teks && pilihan?.finish_reason === "length") {
    throw new Error("Token habis sebelum jawaban selesai (max_tokens terlalu kecil untuk model ini).");
  }
  return teks;
}

async function lewatGeminiLangsung(apiKey, { system, user, maxTokens, temperature, batasWaktuMs }) {
  let errorTerakhir = null;

  for (const model of modelGeminiLangsung()) {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        // Kunci dikirim lewat header, bukan query string, supaya tidak tercatat di log URL.
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          ...(system && { systemInstruction: { parts: [{ text: system }] } }),
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { temperature, maxOutputTokens: maxTokens },
        }),
        signal: AbortSignal.timeout(batasWaktuMs),
      }
    );

    if (response.ok) {
      const data = await response.json();
      const kandidat = data?.candidates?.[0];
      const teks = rapikan(kandidat?.content?.parts?.map((p) => p.text || "").join(""));
      if (teks) return teks;
      errorTerakhir =
        kandidat?.finishReason === "MAX_TOKENS"
          ? "Token habis sebelum jawaban selesai."
          : `Respon kosong dari API${kandidat?.finishReason ? ` (${kandidat.finishReason})` : ""}.`;
      continue;
    }

    const err = await response.json().catch(() => null);
    errorTerakhir = err?.error?.message || `HTTP ${response.status}`;
    // Model tidak ditemukan atau sedang padat: coba model berikutnya. Error lain (kunci salah, kuota) dihentikan.
    if (response.status !== 404 && response.status !== 503) break;
  }

  throw new Error(errorTerakhir || "Respon kosong dari API.");
}

/**
 * Mengirim satu giliran ke LLM. Mengembalikan { teks } atau
 * { error, timeout?, belumDikonfigurasi? } (error = pesan teknis, sudah di-log di server).
 */
export async function tanyaLlm({
  system = "",
  user,
  maxTokens = 400,
  temperature = 0.7,
  batasWaktuMs = BATAS_WAKTU_BAWAAN_MS,
}) {
  const gateway = {
    baseUrl: process.env.LLM_BASE_URL?.trim(),
    apiKey: process.env.LLM_API_KEY?.trim(),
    model: process.env.LLM_MODEL?.trim() || "gemini",
  };
  const kunciGemini =
    process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY;

  const adaGateway = Boolean(gateway.baseUrl && gateway.apiKey);

  if (!adaGateway && !kunciGemini) {
    return { error: "Kunci AI belum dikonfigurasi.", belumDikonfigurasi: true };
  }

  const opsi = { system, user, maxTokens, temperature, batasWaktuMs };
  const langkah = [];
  if (adaGateway) {
    const batas = kunciGemini ? Math.min(batasWaktuMs, BATAS_GATEWAY_DENGAN_CADANGAN_MS) : batasWaktuMs;
    langkah.push({ nama: "gateway", jalankan: () => lewatGateway(gateway, { ...opsi, batasWaktuMs: batas }) });
  }
  if (kunciGemini) {
    langkah.push({ nama: "Gemini langsung", jalankan: () => lewatGeminiLangsung(kunciGemini, opsi) });
  }

  let errorTerakhir = null;
  for (const { nama, jalankan } of langkah) {
    try {
      const teks = await jalankan();
      if (teks) return { teks };
      errorTerakhir = { message: "Respon kosong dari AI." };
    } catch (err) {
      errorTerakhir = err;
    }
    // Detail teknis hanya di log server, tidak ditampilkan ke pengguna.
    console.error(`Gagal memanggil LLM (${nama}):`, errorTerakhir?.message);
  }

  const timeout = errorTerakhir?.name === "TimeoutError" || errorTerakhir?.name === "AbortError";
  return { error: errorTerakhir?.message || "Kesalahan tidak dikenal.", timeout };
}
