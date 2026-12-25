// Three fixes:
// - split view: the left pane reads and saves the PDF page it shows, also when
//   the position is on a blank page, and a position past the end is clamped;
// - the text tool: a note without text is never saved, in page mode and in
//   scroll mode, and scroll mode opens an editor;
// - study rooms: a room's PDF is stored under a fixed file name, so a document
//   with an Arabic name (or symbols, or "/") can start a room.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSource } = require('./load-source.cjs');
const { migratedDb, makeUser, asUser } = require('./helpers/migrated-db.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');

// ── pages ───────────────────────────────────────────────────────────────────
const pages = loadSource('src/lib/workspacePages.ts');
const blank = (insertAfterPage) => ({ type: 'blank', blankPage: { id: `b${insertAfterPage}`, insertAfterPage } });

test('a blank page belongs to the PDF page it follows', () => {
  assert.equal(pages.pdfPageAt({ type: 'pdf', pdfPage: 5 }), 5);
  assert.equal(pages.pdfPageAt(blank(5)), 5);
  // A blank page before the first page: the left pane shows page 1.
  assert.equal(pages.pdfPageAt(blank(0)), 1);
  assert.equal(pages.pdfPageAt(null), null);
});

test('a position past the end is brought back to the last page', () => {
  assert.equal(pages.clampPageIndex(3, 10), 3);
  assert.equal(pages.clampPageIndex(12, 10), 9);
  assert.equal(pages.clampPageIndex(-2, 10), 0);
  assert.equal(pages.clampPageIndex(4, 0), 0);
  assert.equal(pages.clampPageIndex(Number.NaN, 10), 0);
  assert.equal(pages.clampPageIndex(2.7, 10), 2);
});

test('the workspace uses the page the left pane shows for its drawing, images and notes', () => {
  const source = read('src/app/(app)/workspace/page.tsx');
  // Before: these were tied to "the position is a PDF page", so in split view
  // on a blank page the ink was hidden and new strokes were dropped.
  assert.doesNotMatch(source, /currentVP\?\.type === 'pdf'\s*\n?\s*\? getDrawing/);
  assert.match(source, /getDrawing\(activeDocument\.id, leftPdfPage\)/);
  assert.match(source, /saveDrawing\(activeDocument\.id, leftPdfPage, data\)/);
  assert.match(source, /setPageImages\(activeDocument\.id, leftPdfPage, images\)/);
  assert.match(source, /getPageImages\(activeDocument\.id, leftPdfPage\)/);
  // The PDF viewer is told the same page, so what is shown is what is saved.
  assert.match(source, /if \(leftPdfPage !== null\) goToPage\(leftPdfPage\)/);
  // Notes typed on the left in split view are not filed under the blank page.
  assert.match(source, /showSplit && currentVP\?\.type === 'blank' && leftPdfPage !== null\s*\n\s*\? `\$\{activeDocument\.id\}:\$\{leftPdfPage\}`/);
  // The page on screen comes from the clamped position.
  assert.match(source, /const virtualIndex = clampPageIndex\(storedVirtualIndex, virtualSequence\.length\)/);
  assert.match(source, /virtualSequence\[virtualIndex\]/);
});

// ── text notes ──────────────────────────────────────────────────────────────
const drafts = loadSource('src/lib/textNoteDrafts.ts');
const note = (id, content, extra = {}) => ({ id, x: 10, y: 10, width: 20, height: 5, content, fontSize: 13, color: '#222222', ...extra });

test('a new note is not saved until it has text', () => {
  const saved = [note('a', 'first')];
  const fresh = drafts.newTextNote('n', 50, 50);
  assert.equal(fresh.content, '');
  let draft = { note: fresh, index: saved.length };

  // Shown while it is being typed, but nothing to save yet.
  assert.deepEqual(drafts.notesOnScreen(saved, draft).map((n) => n.id), ['a', 'n']);
  let change = drafts.changeTextNote(saved, draft, { ...fresh, content: '  ' }, true);
  assert.equal(change.notes, undefined);
  assert.equal(change.draft.note.content, '  ');
  draft = change.draft;

  // The first real character saves it, at its place.
  change = drafts.changeTextNote(saved, draft, { ...fresh, content: ' h' }, true);
  assert.deepEqual(change.notes.map((n) => [n.id, n.content]), [['a', 'first'], ['n', ' h']]);
  assert.equal(change.draft, null);
});

test('a note whose text is deleted leaves the saved notes and keeps its place while it is edited', () => {
  const saved = [note('a', 'first'), note('b', 'second'), note('c', 'third')];
  let change = drafts.changeTextNote(saved, null, note('b', ''), true);
  assert.deepEqual(change.notes.map((n) => n.id), ['a', 'c']);
  assert.equal(change.draft.index, 1);
  // Still on screen between its neighbours (moving it would close the editor).
  assert.deepEqual(drafts.notesOnScreen(change.notes, change.draft).map((n) => n.id), ['a', 'b', 'c']);
  // Typing again puts it back where it was.
  const back = drafts.changeTextNote(change.notes, change.draft, note('b', 'again'), true);
  assert.deepEqual(back.notes.map((n) => [n.id, n.content]), [['a', 'first'], ['b', 'again'], ['c', 'third']]);
  assert.equal(back.draft, null);
  // Without an open editor an emptied note is simply removed.
  change = drafts.changeTextNote(saved, null, note('b', ''), false);
  assert.deepEqual(change.notes.map((n) => n.id), ['a', 'c']);
  assert.equal(change.draft, null);
});

test('empty notes left by older versions are not shown and go away with the next change', () => {
  const stored = [note('ghost', ''), note('a', 'first'), note('ghost2', '   ')];
  assert.deepEqual(drafts.notesOnScreen(stored, null).map((n) => n.id), ['a']);
  const change = drafts.changeTextNote(stored, null, note('a', 'first', { fontSize: 15 }), false);
  assert.deepEqual(change.notes.map((n) => [n.id, n.fontSize]), [['a', 15]]);
  // Nothing to drop: the same list comes back, so nothing is saved for no reason.
  const clean = [note('a', 'first')];
  assert.equal(drafts.savedNotes(clean), clean);
});

test('a change to a note that is neither saved nor being typed changes nothing', () => {
  const saved = [note('a', 'first')];
  const change = drafts.changeTextNote(saved, null, note('zzz', 'text'), false);
  assert.equal(change.notes, undefined);
  assert.equal(change.draft, null);
});

test('a new note stays inside the page', () => {
  const corner = drafts.newTextNote('n', 99, 120);
  assert.equal(corner.x, 78);
  assert.equal(corner.y, 95);
  const origin = drafts.newTextNote('n', -5, -5);
  assert.equal(origin.x, 0);
  assert.equal(origin.y, 0);
});

test('the notes layer never saves an empty note, and scroll mode opens its editor', () => {
  const layer = read('src/components/TextNotesLayer.tsx');
  // Creating a note opens a draft; it does not call onChange.
  const start = layer.slice(layer.indexOf('const startNoteAt'), layer.indexOf('useImperativeHandle('));
  assert.match(start, /setDraft\(/);
  assert.match(start, /setEditingId\(note\.id\)/);
  assert.doesNotMatch(start, /onChange\(/);
  assert.doesNotMatch(layer, /content: ''/);
  // Every write goes through the rules above.
  assert.doesNotMatch(layer, /onChange\(notesRef\.current/);
  assert.match(layer, /notesOnScreen\(notes, activeDraft\)\.map/);

  const scroll = read('src/components/PDFScrollViewer.tsx');
  // Before: the click layer saved { content: '' } itself and left the text
  // tool at once, so no editor opened and an invisible note stayed behind.
  assert.doesNotMatch(scroll, /content: ''/);
  assert.equal(scroll.match(/notesLayerRef\.current\?\.startNoteAt\(/g).length, 2);
  assert.equal(scroll.match(/<TextNotesLayer\s+ref=\{notesLayerRef\}/g).length, 2);
  const clickLayers = scroll.split('notesLayerRef.current?.startNoteAt(').slice(1).map((part) => part.slice(0, part.indexOf('/>')));
  for (const part of clickLayers) assert.doesNotMatch(part, /onExitTextTool/);
});

// ── room PDFs ───────────────────────────────────────────────────────────────
const HOST = '11111111-1111-4111-8111-111111111111';
const ROOM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function loadRooms(uploads) {
  return loadSource('src/lib/supabase/rooms.ts', {
    './dbShared': {
      userId: async () => HOST,
      sb: () => ({ storage: { from: (bucket) => ({ upload: async (key, _blob, options) => { uploads.push({ bucket, key, options }); return { error: null }; } }) } }),
    },
    '@/lib/planLimits': { ROOM_DURATION_HOURS: 6 },
  });
}

test("a room's PDF is stored under a fixed name, whatever the document is called", async () => {
  const uploads = [];
  const rooms = loadRooms(uploads);
  const expected = `${HOST}/rooms/${ROOM}/document.pdf`;
  assert.equal(rooms.roomPdfPath(HOST, ROOM), expected);
  // Storage accepts only a small set of characters in a key.
  assert.match(expected, /^[\w/!.\-*'() &$@=;:+,?]+$/);

  const pdf = new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])], { type: 'application/pdf' });
  assert.equal(await rooms.uploadRoomPdf(ROOM, pdf), expected);
  assert.deepEqual(uploads.map((u) => [u.bucket, u.key]), [['pdfs', expected]]);

  // Not a PDF: refused before anything is uploaded.
  assert.equal(await rooms.uploadRoomPdf(ROOM, new Blob(['hello'])), null);
  assert.equal(uploads.length, 1);
});

test('no caller puts the document name into the storage path', () => {
  const rooms = read('src/lib/supabase/rooms.ts');
  assert.doesNotMatch(rooms, /\$\{docName\}\.pdf/);
  for (const file of ['src/app/(app)/study-rooms/page.tsx', 'src/app/(app)/workspace/page.tsx']) {
    const source = read(file);
    assert.match(source, /uploadRoomPdf\(roomId, \w+\)/);
    // The name people see is still stored with the room.
    assert.match(source, /createRoom\(roomId, [\w.]+, pdfPath,/);
  }
});

test('room members can read the PDF at the new path, with an Arabic document name', async () => {
  const db = await migratedDb();
  try {
    const rooms = loadRooms([]);
    const host = await makeUser(db, { plan: 'premium' });
    const member = await makeUser(db);
    const outsider = await makeUser(db);
    const { rows } = await asUser(db, host, (tx) => tx.query(
      `INSERT INTO public.study_rooms (id, host_user_id, document_name, pdf_path, status, max_members, expires_at)
       VALUES (gen_random_uuid(), $1::uuid, $2, 'pending', 'active', 5, now() + interval '6 hours') RETURNING id`,
      [host, 'محاضرة ١ / الفصل #2']));
    const roomId = rows[0].id;
    const key = rooms.roomPdfPath(host, roomId);
    await db.query('UPDATE public.study_rooms SET pdf_path = $2 WHERE id = $1', [roomId, key]);
    await db.query('INSERT INTO public.room_members (room_id, user_id) VALUES ($1, $2)', [roomId, member]);

    const canRead = (user) => asUser(db, user, async (tx) => (await tx.query('SELECT public.can_read_pdf_object($1) AS ok', [key])).rows[0].ok);
    assert.equal(await canRead(host), true);
    assert.equal(await canRead(member), true);
    assert.equal(await canRead(outsider), false);
    const stored = await db.query('SELECT document_name FROM public.study_rooms WHERE id = $1', [roomId]);
    assert.equal(stored.rows[0].document_name, 'محاضرة ١ / الفصل #2');
  } finally {
    await db.close();
  }
});
