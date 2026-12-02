// The AI panel's "Create flashcards" turns the model's JSON reply into cards
// that can be saved as a deck, instead of printing raw JSON.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadSource } = require('./load-source.cjs');

const { parseFlashcards } = loadSource('src/lib/parseFlashcards.ts', {}, new Map());

test('parses a fenced JSON array', () => {
  const reply = '```json\n[\n {"question":"What is U?","answer":"Internal energy."},\n {"question":"Is Q a state function?","answer":"No."}\n]\n```';
  assert.deepEqual(parseFlashcards(reply), [
    { question: 'What is U?', answer: 'Internal energy.' },
    { question: 'Is Q a state function?', answer: 'No.' },
  ]);
});

test('tolerates a sentence around the array and front/back keys', () => {
  const reply = 'Here are your cards: [{"front":" A ","back":" B "}] Good luck!';
  assert.deepEqual(parseFlashcards(reply), [{ question: 'A', answer: 'B' }]);
});

test('drops malformed entries and returns null when nothing is usable', () => {
  assert.deepEqual(parseFlashcards('[{"question":"Q"},{"question":"Q2","answer":"A2"},5,null]'), [{ question: 'Q2', answer: 'A2' }]);
  assert.equal(parseFlashcards('Sorry, I could not read this page.'), null);
  assert.equal(parseFlashcards('[not json]'), null);
  assert.equal(parseFlashcards('[{"question":"","answer":""}]'), null);
});

test('the panel renders parsed cards with a Save as deck action', () => {
  const src = fs.readFileSync('src/components/AIAssistantTabContent.tsx', 'utf8');
  assert.match(src, /action === 'flashcards' \? parseFlashcards\(response\) : null/);
  assert.match(src, /createFlashcardDeck\(\{/);
  assert.match(src, /t\('ai_save_deck'\)/);
  assert.match(fs.readFileSync('src/lib/i18n.ts', 'utf8'), /ai_save_deck: 'Save as deck'/);
  assert.match(src, /docId: documentId \?\? null/);
  const page = fs.readFileSync('src/app/(app)/workspace/page.tsx', 'utf8');
  assert.match(page, /documentId=\{activeDocument\?\.id\}/);
});
