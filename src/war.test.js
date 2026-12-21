import {test} from 'node:test';
import assert from 'node:assert/strict';
import {analyzeWar,demoWar} from './war.js';
test('sin guerra no hay análisis',()=>assert.equal(analyzeWar({state:'notInWar'}),null));
test('cuenta ataques, participantes sin atacar y ataques restantes',()=>{const a=analyzeWar(demoWar);assert.equal(a.attacks.length,2);assert.equal(a.notAttacked.length,2);assert.equal(a.unusedAttacks,4);assert.equal(a.averageStars,2.5);assert.equal(a.averageDestruction,87.5);assert.equal(a.triples,1);assert.equal(a.attacks[0].defenderName,'Defensor 2');assert.equal(a.pending.some(m=>m.name==='Martin'),false)});
test('un miembro con un ataque conserva uno pendiente',()=>{const w=structuredClone(demoWar);w.clan.members[0].attacks.pop();const a=analyzeWar(w);assert.equal(a.unusedAttacks,5);assert.equal(a.pending[0].remaining,1);assert.equal(a.notAttacked.length,2)});
test('preparación sin ataques evita divisiones por cero',()=>{const w=structuredClone(demoWar);w.state='preparation';w.clan.members.forEach(m=>delete m.attacks);const a=analyzeWar(w);assert.equal(a.averageStars,null);assert.equal(a.unusedAttacks,6)});
