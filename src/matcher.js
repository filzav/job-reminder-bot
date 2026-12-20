import { GoogleGenAI, Type } from '@google/genai';

function safeJsonParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    const match = String(text || '').match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}

export class JobMatcher {
  constructor(apiKey, model = 'gemini-3.5-flash-lite') {
    this.ai = new GoogleGenAI({ apiKey });
    this.model = model;
  }

  async summarizeCv(cvText) {
    const prompt = `Kamu adalah asisten rekrutmen profesional. Ringkas CV berikut dalam Bahasa Indonesia secara singkat (maksimal 4 baris):
- Role / posisi utama kandidat
- Pengalaman / level senioritas
- Skill utama (maksimal 8 skill)

CV:
${cvText.slice(0, 12_000)}`;

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        temperature: 0.2,
      },
    });

    return (response.text || '').trim();
  }

  async extractJobsFromPage(pageDigest, sourceUrl, maxJobs = 15) {
    const prompt = `Ekstrak daftar lowongan kerja dari teks halaman web berikut.
Halaman sumber: ${sourceUrl}
Aturan:
- Hanya ambil lowongan kerja nyata (abaikan menu navigasi, artikel blog, atau tombol umum).
- Maksimal ${maxJobs} lowongan terbaru/paling relevan.
- Jika URL detail lowongan tertulis dalam tanda kurung di sebelah judul, masukkan ke field "url". Jika tidak ada, gunakan "${sourceUrl}".
- Jika halaman ini adalah halaman detail 1 lowongan saja, kembalikan array berisi 1 item lowongan tersebut.
- Jika tidak ada lowongan kerja sama sekali, kembalikan array kosong [].

Konten halaman:
${pageDigest}`;

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              company: { type: Type.STRING },
              location: { type: Type.STRING },
              url: { type: Type.STRING },
              description: { type: Type.STRING },
            },
            required: ['title'],
          },
        },
      },
    });

    const parsed = safeJsonParse(response.text, []);
    return Array.isArray(parsed) ? parsed : [];
  }

  async evaluateMatch(cvText, job, threshold = 70) {
    const jobContext = [
      `Judul Posisi: ${job.title}`,
      job.company ? `Perusahaan: ${job.company}` : '',
      job.location ? `Lokasi: ${job.location}` : '',
      job.url ? `URL: ${job.url}` : '',
      `Deskripsi Lowongan:\n${job.description || '(Deskripsi singkat, gunakan judul dan info yang tersedia)'}`,
    ]
      .filter(Boolean)
      .join('\n');

    const prompt = `Kamu adalah career advisor & recruiter AI. Bandingkan CV kandidat dengan lowongan kerja berikut secara objektif.
Berikan skor kecocokan 0 sampai 100 berdasarkan kesesuaian role, skill teknis/non-teknis, dan level pengalaman.
Panduan skor:
- 85-100: Sangat cocok (skill & pengalaman kuat sesuai kebutuhan utama)
- 70-84: Cocok (mayoritas skill & role relevan, ada sedikit gap minor)
- 50-69: Cukup/kurang cocok (ada irisan tapi banyak requirement penting belum terpenuhi)
- 0-49: Tidak cocok (bidang/role berbeda jauh)

Gunakan Bahasa Indonesia yang ringkas dan jelas untuk summary, matchingPoints, dan missingSkills.

=== CV KANDIDAT ===
${cvText.slice(0, 12_000)}

=== LOWONGAN KERJA ===
${jobContext.slice(0, 8_000)}`;

    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            score: { type: Type.INTEGER },
            summary: { type: Type.STRING },
            matchingPoints: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            missingSkills: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ['score', 'summary', 'matchingPoints', 'missingSkills'],
        },
      },
    });

    const parsed = safeJsonParse(response.text, null);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.score === undefined) {
      throw new Error('Respons JSON evaluasi dari Gemini tidak valid atau terpotong.');
    }

    const numericScore = Number(parsed.score);
    if (Number.isNaN(numericScore)) {
      throw new Error('Skor evaluasi dari Gemini bukan angka yang valid.');
    }

    const score = Math.min(100, Math.max(0, Math.round(numericScore)));
    return {
      score,
      isMatch: score >= threshold,
      summary: String(parsed.summary || '').trim(),
      matchingPoints: Array.isArray(parsed.matchingPoints)
        ? parsed.matchingPoints.slice(0, 3).map(String)
        : [],
      missingSkills: Array.isArray(parsed.missingSkills)
        ? parsed.missingSkills.slice(0, 3).map(String)
        : [],
    };
  }
}
