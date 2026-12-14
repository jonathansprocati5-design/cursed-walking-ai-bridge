import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { KnowledgeBase } from '../ai-core/knowledgeBase.js';

const KB_DIR = path.resolve(process.cwd(), 'knowledge-base');

test('KnowledgeBase loads all Cursed Walking markdown and json documents', async () => {
  const kb = new KnowledgeBase(KB_DIR);
  const count = await kb.load();

  assert.ok(count >= 10, `Esperava >= 10 chunks indexados, obteve ${count}`);
  const sources = kb.getSourceFiles();
  assert.ok(sources.includes('01-overview-and-world.md'));
  assert.ok(sources.includes('02-zombies-phases-hordes.md'));
  assert.ok(sources.includes('03-infection-and-survival.md'));
  assert.ok(sources.includes('04-weapons-armor-create.md'));
  assert.ok(sources.includes('05-the-depths-endgame.md'));
  assert.ok(sources.includes('mods-and-troubleshooting.json'));
});

test('KnowledgeBase retrieves accurate RAG context for infection and Foxweed vaccine', async () => {
  const kb = new KnowledgeBase(KB_DIR);
  await kb.load();

  const { contextText, sources } = await kb.retrieveContext(
    'como curar infeccao de zumbi com vacina foxweed',
    3
  );

  assert.ok(sources.includes('03-infection-and-survival.md'));
  assert.match(contextText, /Foxweed/i);
  assert.match(contextText, /350/i);
});

test('KnowledgeBase retrieves accurate RAG context for The Depths endgame and hordes', async () => {
  const kb = new KnowledgeBase(KB_DIR);
  await kb.load();

  const depthsRes = await kb.retrieveContext('como chegar em the depths minerar tungstenio e pressao', 3);
  assert.ok(depthsRes.sources.includes('05-the-depths-endgame.md'));
  assert.match(depthsRes.contextText, /Drill Room/i);

  const hordeRes = await kb.retrieveContext('de quantos em quantos dias vem horda blood moon', 3);
  assert.ok(hordeRes.sources.includes('02-zombies-phases-hordes.md'));
  assert.match(hordeRes.contextText, /10 dias/i);
});
