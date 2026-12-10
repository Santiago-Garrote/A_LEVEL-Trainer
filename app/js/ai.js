// AI marking via OpenRouter (OpenAI-compatible chat completions API).
import * as db from "./db.js";

const API = "https://openrouter.ai/api/v1";
export const DEFAULT_MODEL = "anthropic/claude-sonnet-5.5";

export async function config() {
  return {
    key: await db.setting("openrouterKey", ""),
    model: await db.setting("openrouterModel", DEFAULT_MODEL),
  };
}

export const enabled = async () => Boolean((await config()).key);

/** Vision-capable models, cheapest first. Public endpoint, no key needed. */
export async function listModels() {
  const res = await fetch(`${API}/models`);
  if (!res.ok) throw new Error(`OpenRouter models: HTTP ${res.status}`);
  const { data } = await res.json();
  return data
    .filter((m) => m.architecture?.input_modalities?.includes("image") && !m.id.endsWith(":batch"))
    .map((m) => ({
      id: m.id,
      name: m.name,
      structured: (m.supported_parameters ?? []).includes("structured_outputs"),
      // $ per 1M tokens
      input: Number(m.pricing?.prompt ?? 0) * 1e6,
      output: Number(m.pricing?.completion ?? 0) * 1e6,
    }))
    .sort((a, b) => a.input - b.input);
}

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["score", "max", "points", "feedback"],
  properties: {
    score: { type: "integer", description: "Total marks awarded" },
    max: { type: "integer", description: "Total marks available" },
    points: {
      type: "array",
      description: "One entry per question part / marking point in the mark scheme",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["part", "awarded", "available", "comment"],
        properties: {
          part: { type: "string", description: "e.g. 2(b)(i)" },
          awarded: { type: "integer" },
          available: { type: "integer" },
          comment: { type: "string", description: "Why marks were given or lost, citing mark scheme codes (M1, A1, B1, C1...)" },
        },
      },
    },
    feedback: { type: "string", description: "2-4 sentences: the main misconception or gap and how to fix it" },
  },
};

const SYSTEM = `You are a senior Cambridge International AS & A Level examiner.
Mark the student's answer strictly against the official mark scheme provided, following Cambridge conventions:
- M marks for method, A marks for accuracy (dependent on the related M mark), B marks independent, C marks for compensatory working (awarded implicitly if the final answer is correct).
- Allow error carried forward (ECF / FT) only where the mark scheme allows it.
- Accept equivalent wording and alternative valid methods; do not reward vague or irrelevant answers.
- Parts the student left blank score 0.
- If the student only answered some parts, still report every part so they see what they missed.
Be concise and specific. Address the student directly.`;

/** The system prompt: the examiner role plus, when the pack has them, Cambridge's own marking rules for this paper. */
function systemPrompt(rules) {
  if (!rules) return SYSTEM;
  return `${SYSTEM}

Below are Cambridge's own marking rules, copied from the front of this paper's mark scheme (generic principles,
subject-specific principles, mark types and annotations). Apply them exactly as an examiner would; where they
are more specific than the guidance above, they win.

${rules}`;
}

async function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** Downscale a user photo so requests stay small (longest side ≤ 1600px, JPEG). */
export async function shrinkPhoto(file, maxSide = 1600) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const canvas = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}

const image = (url) => ({ type: "image_url", image_url: { url } });
const text = (t) => ({ type: "text", text: t });

/**
 * Mark a structured answer.
 * @param q question record; answerText typed answer; photos array of Blobs (student's working)
 */
export async function mark(q, answerText, photos = []) {
  const { key, model } = await config();
  if (!key) throw new Error("No OpenRouter API key set (Settings).");
  const rules = (await db.get("packs", q.subject))?.principles?.[String(q.component)];

  const qImg = await blobToDataURL(await db.get("images", q.image));
  const msBlob = q.msImage && (await db.get("images", q.msImage));
  const content = [
    text(`QUESTION (${q.marks ?? "?"} marks total). Image of the question paper:`),
    image(qImg),
    text(`Extracted question text (may have formatting errors; trust the image):\n${q.text}`),
  ];
  for (const [i, n] of (q.insert ?? []).entries()) {
    const blob = await db.get("images", n);
    if (blob) content.push(text(`INSERT (source material the question refers to), page ${i + 1}:`), image(await blobToDataURL(blob)));
  }
  if (msBlob) {
    content.push(text("OFFICIAL MARK SCHEME for this question:"), image(await blobToDataURL(msBlob)));
    if (q.msText) content.push(text(`Extracted mark scheme text:\n${q.msText}`));
    for (const [i, n] of (q.grid ?? []).entries()) {
      const blob = await db.get("images", n);
      if (blob) content.push(text(`LEVEL DESCRIPTORS / MARKING GRID from the same mark scheme (use them where the mark scheme refers to levels or tables), page ${i + 1}:`), image(await blobToDataURL(blob)));
    }
  } else {
    content.push(text("No mark scheme is available: mark as an expert examiner would, and say so in the feedback."));
  }
  content.push(text(`STUDENT ANSWER (typed):\n${answerText?.trim() || "(none typed)"}`));
  if (q.photo === "drawing" && !photos.length) {
    content.push(text("NOTE: this question asks the student to draw something (a sketch, graph or diagram) and no photo of a drawing was provided. " +
      "Marks that need the drawing itself cannot be awarded for a written description of it; mark the other parts as normal, and say in the feedback that the sketch was missing."));
  }
  for (const [i, p] of photos.entries()) {
    content.push(text(`Photo ${i + 1} of the student's written working:`), image(await blobToDataURL(p)));
  }

  const ask = async () => {
    const res = await fetch(`${API}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Title": "A-Level Trainer",
      },
      body: JSON.stringify({
        model,
        // reasoning models spend much of this thinking before they write the JSON
        max_tokens: 16000,
        messages: [
          { role: "system", content: systemPrompt(rules) + "\n\nReply with only the JSON object described by the schema, no other text." },
          { role: "user", content },
        ],
        response_format: { type: "json_schema", json_schema: { name: "marking", strict: true, schema: SCHEMA } },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message ?? `OpenRouter HTTP ${res.status}`);
    return body;
  };
  // free and smaller models are flaky with JSON: one retry before giving up
  let body, result;
  for (let attempt = 0; attempt < 2 && !result; attempt++) {
    body = await ask();
    result = readResult(body.choices?.[0]);
  }
  if (!result) throw new Error(failure(body.choices?.[0], body.model ?? model));
  if (q.marks) result.max = q.marks;
  result.score = Math.max(0, Math.min(result.score, result.max));
  result.model = body.model ?? model;
  result.cost = body.usage?.cost;
  return result;
}

/** The marking object from a reply: in the content, fenced or wrapped in prose, or (some reasoning models) in the reasoning. */
function readResult(choice) {
  for (const s of [choice?.message?.content, choice?.message?.reasoning]) {
    const r = typeof s === "string" && findJSON(s);
    if (r && Number.isFinite(Number(r.score))) {
      return { score: Math.round(Number(r.score)), max: Number(r.max) || 0, points: Array.isArray(r.points) ? r.points : [], feedback: String(r.feedback ?? "") };
    }
  }
  return null;
}

/** Last parseable {...} object holding a "score" (text around it, LaTeX braces and code fences are skipped). */
function findJSON(s) {
  try {
    return JSON.parse(s);
  } catch {}
  // anchor on each "score" key from the end: its object opens at the nearest { before it and closes at some } after
  for (let at = s.lastIndexOf('"score"'); at >= 0; at = s.lastIndexOf('"score"', at - 1)) {
    const start = s.lastIndexOf("{", at);
    if (start < 0) break;
    for (let end = s.indexOf("}", at), tries = 0; end >= 0 && tries < 400; end = s.indexOf("}", end + 1), tries++) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch {}
    }
  }
  return null;
}

function failure(choice, model) {
  const why = choice?.finish_reason === "length" ? "it ran out of room before finishing"
    : !choice?.message?.content ? "it sent back an empty reply"
    : "its reply had no marking JSON in it";
  return `${model} couldn't mark this: ${why}. Try again, or pick another model in Settings.`;
}
