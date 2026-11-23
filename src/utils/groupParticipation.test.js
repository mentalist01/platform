import test from 'node:test';
import assert from 'node:assert/strict';
import {isGroupLessonAssigned, isGroupLessonAbsenceWaived, participationOccurrence, requiredGroupLessonParticipants} from './groupParticipation.js';
import {normalizeLearningGroup,normalizeLearningLessonSession,updateLearningLessonSession} from '../../server/learningGroups.js';
test('dated participation history applies in Moscow without changing previous lessons or other members',()=>{
  const group=normalizeLearningGroup({id:'g',teacherId:'t',name:'Group',members:[{studentId:'a',participationPlans:[{from:'2026-10-01',mode:'selected',slots:['wednesday|20:00']},{from:'2026-11-01',mode:'all',slots:[]}]},{studentId:'b'}]});
  const friday={id:'l',groupId:'g',teacherId:'t',participantIds:['a','b'],startAt:'2026-10-02T17:00:00Z',status:'completed',durationMinutes:60};
  assert.equal(isGroupLessonAssigned(group,'a',friday),false);
  assert.equal(isGroupLessonAssigned(group,'b',friday),true);
  assert.equal(isGroupLessonAssigned(group,'a',{...friday,startAt:'2026-09-25T17:00:00Z'}),true);
  assert.equal(isGroupLessonAssigned(group,'a',{...friday,startAt:'2026-11-06T17:00:00Z'}),true);
  assert.deepEqual(requiredGroupLessonParticipants(group,friday),['b']);
  assert.equal(isGroupLessonAssigned(group,'a',{...friday,participationOverrides:{a:true}}),true);
  assert.deepEqual(participationOccurrence({startAt:'2026-10-01T22:30:00Z'}),{day:'2026-10-02',time:'01:30',slot:'friday|01:30'});
});
test('rescheduling an assigned lesson preserves its participation slot and normalization preserves exceptions',()=>{
  const group={members:[{studentId:'a',participationPlans:[{from:'2026-10-01',mode:'selected',slots:['wednesday|20:00']}]}]};
  const lesson=normalizeLearningLessonSession({id:'l',groupId:'g',teacherId:'t',participantIds:['a'],startAt:'2026-10-07T17:00:00Z',participationOverrides:{a:true,outsider:false}});
  const moved=updateLearningLessonSession(lesson,{startAt:'2026-10-09T18:00:00Z'});
  assert.equal(moved.participationSlot,'wednesday|20:00');
  assert.equal(isGroupLessonAssigned(group,'a',{...moved,participationOverrides:{}}),true);
  assert.deepEqual(moved.participationOverrides,{a:true});
});

test('late enrolment does not assign earlier lessons, including an earlier slot on the same day', () => {
  const group = normalizeLearningGroup({ id: 'g', teacherId: 't', name: 'Group', members: [
    { studentId: 'first', joinedAt: '2026-10-26T12:00:00+03:00' },
    { studentId: 'late', joinedAt: '2026-11-19T18:00:00+03:00', addedAfterStart: true },
  ] });
  const prior = { date: '2026-11-17', time: '16:00', participantIds: ['first', 'late'] };
  const sameDay = { date: '2026-11-19', time: '17:00' };
  const afterJoin = { date: '2026-11-19', time: '19:00' };
  assert.deepEqual(requiredGroupLessonParticipants(group, prior), ['first']);
  assert.equal(isGroupLessonAssigned(group, 'late', sameDay), false);
  assert.equal(isGroupLessonAssigned(group, 'late', afterJoin), true);
  assert.equal(isGroupLessonAssigned(group, 'late', { weekdayKey: 'thursday', time: '19:00' }), true);
  assert.equal(isGroupLessonAssigned(group, 'late', { ...prior, participationOverrides: { late: true } }), true);
  assert.equal(isGroupLessonAssigned(group, 'late', prior, { preservePaidHistory: true }), true);
  assert.equal(isGroupLessonAssigned(group, 'late', { ...prior, participationOverrides: { late: false } }, { preservePaidHistory: true }), false);
});
test('saving or editing a plan today preserves lessons that already started today',()=>{
  const group={members:[{studentId:'a',participationPlans:[
    {from:'2026-10-01',effectiveAt:'2026-10-01T09:00:00+03:00',mode:'selected',slots:['thursday|12:00']},
    {from:'2026-10-01',effectiveAt:'2026-10-01T15:00:00+03:00',mode:'selected',slots:['friday|20:00']},
  ]}]};
  const lesson=time=>({startAt:`2026-10-01T${time}:00+03:00`});
  assert.equal(isGroupLessonAssigned(group,'a',lesson('08:00')),true);
  assert.equal(isGroupLessonAssigned(group,'a',lesson('12:00')),true);
  assert.equal(isGroupLessonAssigned(group,'a',lesson('14:00')),false);
  assert.equal(isGroupLessonAssigned(group,'a',lesson('20:00')),false);
});
test('a missed lesson exemption survives a time edit and never changes another pupil or enrolment',()=>{
  const group={members:[{studentId:'a'},{studentId:'b'}]};
  const lesson=normalizeLearningLessonSession({id:'l',groupId:'g',teacherId:'t',participantIds:['a','b'],startAt:'2026-10-07T17:00:00Z',
    absenceWaivers:{a:{markedAt:'2026-10-07T18:00:00Z',markedById:'t'},foreign:{markedAt:'2026-10-07T18:00:00Z'},b:{markedAt:'invalid'}}});
  const moved=updateLearningLessonSession(lesson,{startAt:'2026-10-08T18:00:00Z'});
  assert.equal(isGroupLessonAbsenceWaived(moved,'a'),true);
  assert.equal(isGroupLessonAbsenceWaived(moved,'b'),false);
  assert.equal(isGroupLessonAbsenceWaived(moved,'foreign'),false);
  assert.equal(isGroupLessonAssigned(group,'a',moved),true);
  assert.deepEqual(moved.absenceWaivers,lesson.absenceWaivers);
});
