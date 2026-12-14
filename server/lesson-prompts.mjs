// Lesson prompt text kept from the old generator. The model call is not wired yet.
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);

export function lessonContext(body) {
  const cls = clean(body.cls, 60);
  const subject = clean(body.subject, 80);
  const topic = clean(body.topic, 200);
  const dur = Math.min(180, Math.max(10, Number(body.dur) || 40));
  const term = clean(body.term, 20);
  const week = clean(body.week, 4);
  const ctx = `Class: ${cls || "not given"}\nSubject: ${subject || "not given"}\nTopic: ${topic}${term ? "\nTerm: " + term : ""}${week ? "\nWeek: " + week + " of the term" : ""}`;
  return { ctx, dur, topic };
}

export function planPrompt(ctx, dur) {
  return `Write a complete lesson plan for a Nigerian school. Follow the NERDC (Nigerian Educational Research and Development Council) national curriculum for this class and subject, and fit the topic to the stated term and week of a typical Nigerian scheme of work.\n${ctx}\nDuration: ${dur} minutes\n\nReturn ONLY a JSON object (no markdown fences) with exactly these keys:\n"prior": string, what pupils already know,\n"objectives": array of 3-5 strings that complete the sentence "By the end of the lesson, the students should be able to" (give only the part after it, starting with a measurable verb),\n"materials": string, instructional materials,\n"refs": string, reference materials,\n"intro": string, introduction/set induction,\n"steps": array of 3-5 objects {"title": string, "teacher": string (teacher's activities), "pupils": string (students' activities), "board": string (2 to 5 short points the teacher writes on the board for this step, one per line), "min": number} whose min values add up to about ${dur},\n"evaluation": array of 4-6 questions with a mix of recall and application,\n"summary": string, conclusion,\n"assignment": string.\nUse British English, simple clear wording suited to the class level, Nigerian examples and context where natural. Be accurate.`;
}

export function notePrompt(ctx) {
  return `Write a comprehensive lesson note for a Nigerian school lesson. The teacher will write it on the board and pupils will copy and study it, so it must be complete enough to learn the whole topic from.\n${ctx}\n\nReturn ONLY a JSON object (no markdown fences) with one key "note": a string of 700 to 1000 words, using \\n for line breaks. Structure it with headings, each on its own line and starting with "## ". Use these headings where they fit the topic and add more where needed: ## Introduction, ## Meaning, ## (several sections that explain the topic in detail, such as types, parts, stages, causes, steps, rules or properties, each explained clearly), ## Examples (at least four, each explained), ## Importance and uses, ## Key terms (at least six, written as "Term - meaning"), ## Summary (five to seven points). For topics with calculations or procedures, include worked examples with every step shown. Use numbered points (1. 2. 3.) for lists. No tables. Use British English, wording suited to the class level, and Nigerian examples where natural. Be accurate.`;
}
