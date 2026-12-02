import { sb, userId } from './dbShared';

// ── Global Search ─────────────────────────────────────────────────────────────

export interface GlobalSearchResult {
  type: 'document' | 'text_note' | 'voice_note' | 'bookmark' | 'flashcard';
  docId: string;
  docName: string;
  pageNum?: number;
  content: string;
}

export async function globalSearch(query: string): Promise<GlobalSearchResult[]> {
  const uid = await userId(); if (!uid || !query.trim()) return [];
  // % and _ are LIKE wildcards; typed literally they must match literally.
  const q = query.trim().replace(/[\\%_]/g, (c) => `\\${c}`);

  const [docsRes, notesRes, vnRes, bmRes, fcQuestionRes, fcAnswerRes] = await Promise.all([
    sb().from('documents').select('id, name').eq('user_id', uid).ilike('name', `%${q}%`).limit(5),
    sb().from('text_notes').select('document_id, page_key, content').eq('user_id', uid).ilike('content', `%${q}%`).limit(10),
    sb().from('voice_notes').select('document_id, page_number, title').eq('user_id', uid).ilike('title', `%${q}%`).limit(5),
    sb().from('bookmarks').select('document_id, virtual_index, label').eq('user_id', uid).ilike('label', `%${q}%`).limit(5),
    sb().from('flashcards').select('id, doc_id, page_num, question').eq('user_id', uid).ilike('question', `%${q}%`).limit(5),
    sb().from('flashcards').select('id, doc_id, page_num, question').eq('user_id', uid).ilike('answer', `%${q}%`).limit(5),
  ]);
  const flashcards = [...(fcQuestionRes.data ?? []), ...(fcAnswerRes.data ?? [])]
    .filter((card, index, all) => all.findIndex((c) => c.id === card.id) === index).slice(0, 6);

  // Build doc name map from documents result + a lookup for other tables
  const docMap: Record<string, string> = {};
  for (const d of docsRes.data ?? []) docMap[d.id] = d.name;

  // For notes/vn/bookmarks we may need doc names not in docsRes — fetch them
  const missingIds = new Set<string>();
  for (const r of [...(notesRes.data ?? []), ...(vnRes.data ?? []), ...(bmRes.data ?? [])]) {
    const did = r.document_id;
    if (did && !docMap[did]) missingIds.add(did);
  }
  for (const c of flashcards) if (c.doc_id && !docMap[c.doc_id]) missingIds.add(c.doc_id);
  if (missingIds.size > 0) {
    const { data: extraDocs } = await sb().from('documents').select('id, name').in('id', [...missingIds]);
    for (const d of extraDocs ?? []) docMap[d.id] = d.name;
  }

  const results: GlobalSearchResult[] = [];

  for (const d of docsRes.data ?? []) {
    results.push({ type: 'document', docId: d.id, docName: d.name, content: d.name });
  }
  for (const n of notesRes.data ?? []) {
    const pageNum = parseInt(n.page_key ?? '1', 10) || 1;
    results.push({ type: 'text_note', docId: n.document_id, docName: docMap[n.document_id] ?? '', pageNum, content: n.content });
  }
  for (const v of vnRes.data ?? []) {
    const pageNum = parseInt(String(v.page_number ?? 1), 10) || 1;
    results.push({ type: 'voice_note', docId: v.document_id, docName: docMap[v.document_id] ?? '', pageNum, content: v.title ?? 'Voice note' });
  }
  for (const b of bmRes.data ?? []) {
    results.push({ type: 'bookmark', docId: b.document_id, docName: docMap[b.document_id] ?? '', pageNum: b.virtual_index ?? undefined, content: b.label ?? 'Bookmark' });
  }

  for (const c of flashcards) {
    results.push({ type: 'flashcard', docId: c.doc_id ?? '', docName: c.doc_id ? docMap[c.doc_id] ?? '' : '', pageNum: c.page_num ?? undefined, content: c.question });
  }

  return results;
}
