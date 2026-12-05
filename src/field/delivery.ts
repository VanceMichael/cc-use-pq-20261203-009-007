import {
    conflict, expectRevision, find, insert, participants, refuse,
    type Actor,type Booking,type FieldRecord,type Lesson,type Mark,type Minute,type Outcome,type State,
} from '../model.js';
import { eligibility } from '../program/eligibility.js';
import { issueInvoice } from '../finance/billing.js';
import { flushExpired } from '../sales/admission.js';
import {
    attendanceProven, ensureField, factKey, lockBookingFacts, materialize, onlineReportId,
    receiveReport, recognizedBps, seedLeadDuties,
} from './reporting.js';

function actingCoach(lesson:Lesson,actor:Actor) {
    if (!lesson.coaches.includes(actor.id) || actor.role!=='coach') {
        refuse('coach_assignment','只有本次课的教练能够登记授课事实');
    }
}

function locate(state:State,id:string,actor:Actor) {
    const booking=find(state.bookings,id,'booking');
    const lesson=find(state.lessons,booking.lesson,'lesson');
    actingCoach(lesson,actor);
    if (lesson.status!=='running' || booking.status!=='enrolled') {
        conflict('field_closed','当前学员未进入可登记出勤的课次');
    }
    const field=find(state.field,id,'field');
    return {booking,lesson,field};
}

export function openClass(state:State,id:string,expected:number,actor:Actor,now:Minute) {
    const lesson=find(state.lessons,id,'lesson');
    actingCoach(lesson,actor);
    if (lesson.status!=='open' || now<lesson.start || now>=lesson.end) {
        conflict('activation_window','开课须在计划的课次时段内');
    }
    expectRevision(lesson.rosterRevision,expected);
    flushExpired(state,now,id);
    const booked=participants(state,id,now).filter(row=>row.status==='enrolled');
    if (!booked.length) {
        conflict('empty_roster','没有已确认学员的课程不能开课');
    }
    for (const entry of booked) {
        insert(state.field,entry.id,{booking:entry.id,marks:[],revision:1});
    }
    seedLeadDuties(state,lesson);
    lesson.status='running';
    lesson.openedAt=now;
    lesson.rosterRevision+=1;
    return {lesson,bookings:booked.map(entry=>entry.id)};
}

/**
 * 断线后补办开课：课次时段已过、尚未开课时，由教务或当班教练把课次置为可补报状态，
 * 并为每名当班教练冻结负责区间。名册在开课时点冻结。
 */
export function reopenForBackfill(state:State,id:string,expected:number,actor:Actor,now:Minute) {
    const lesson=find(state.lessons,id,'lesson');
    if (actor.role!=='office' && actor.role!=='coach') {
        refuse('backfill_role','只有教务或当班教练能够补办开课');
    }
    if (actor.role==='coach' && !lesson.coaches.includes(actor.id)) {
        refuse('coach_assignment','只有本次课的教练能够补办开课');
    }
    if (lesson.status!=='open' || now<lesson.end) {
        conflict('backfill_window','仅课次结束后仍未在线开课的班次可以补办开课');
    }
    expectRevision(lesson.rosterRevision,expected);
    flushExpired(state,now,id);
    const booked=participants(state,id,now).filter(row=>row.status==='enrolled');
    if (!booked.length) {
        conflict('empty_roster','没有已确认学员的课程不能补办开课');
    }
    for (const entry of booked) {
        if (!state.field[entry.id]) {
            state.field[entry.id]={booking:entry.id,marks:[],revision:1};
        }
    }
    seedLeadDuties(state,lesson);
    lesson.status='running';
    lesson.openedAt=now;
    lesson.rosterRevision+=1;
    return {lesson,bookings:booked.map(entry=>entry.id),backfill:true};
}

export function markCheckin(state:State,id:string,expected:number,actor:Actor,now:Minute) {
    const {field,lesson,booking}=locate(state,id,actor);
    expectRevision(field.revision,expected);
    if (field.checkin || field.resolution || now>=lesson.end) {
        conflict('checkin_state','已签到、已记出勤结果或已过签到时间');
    }
    const learner=find(state.learners,booking.learner,'learner');
    const qualification=eligibility(learner,lesson.product,lesson.start,lesson.end,now);
    field.checkin={booking:id,by:actor.id,at:now,eligibility:structuredClone(qualification)};
    field.revision+=1;
    receiveReport(state,{
        id:onlineReportId(state,id,'attendance'),booking:id,kind:'attendance',
        note:'在线签到',occurredAt:now,
    },actor,now);
    return field;
}

export function markStage(state:State,id:string,expected:number,data:Omit<Mark,'by'>,actor:Actor,now:Minute) {
    const {lesson,field}=locate(state,id,actor);
    expectRevision(field.revision,expected);
    if (!field.checkin || field.resolution || data.at>now || data.at<field.checkin.at || data.at>=lesson.end) {
        conflict('stage_window','须在签到后、课程结束前实际完成并登记该阶段');
    }
    if (data.stage<0 || data.stage>=lesson.product.stageWeights.length) {
        refuse('unknown_stage','阶段不在开课时承诺的教学大纲内');
    }
    const previous=field.marks.at(-1);
    if (data.stage!==field.marks.length || (previous && (previous.at>data.at || previous.units!==10000))) {
        conflict('stage_sequence','先完成前一阶段，补记时间须符合实际授课顺序');
    }
    if (data.units<1 || data.units>10000) {
        refuse('stage_units','阶段完成量必须处于 1 到 10000');
    }
    field.marks.push({...data,by:actor.id});
    field.revision+=1;
    receiveReport(state,{
        id:onlineReportId(state,id,'teaching',data.stage),booking:id,kind:'teaching',
        stage:data.stage,units:data.units,note:data.note,occurredAt:data.at,
    },actor,now);
    return field;
}

function taughtFraction(state:State,lesson:Lesson,field:FieldRecord) {
    return recognizedBps(state,lesson,field.booking);
}

function applicable(state:State,lesson:Lesson,field:FieldRecord,kind:Outcome, now:Minute) {
    const taught=taughtFraction(state,lesson,field);
    if (kind==='taught' && (!field.checkin || taught!==10000)) {
        conflict('incomplete_teaching','未实际完整教学，不可登记全课交付');
    }
    if (kind==='interrupted' && (!field.checkin || taught<=0 || taught>=10000)) {
        conflict('interruption_evidence','中断须有签到及部分授课事实');
    }
    if (kind==='excused' && taught>0) {
        conflict('delivery_exists','已有授课记录，请按实际部分交付办理');
    }
    if (kind==='absent' && (attendanceProven(state,field.booking)
        || recognizedBps(state,lesson,field.booking)>0 || now<lesson.end)) {
        conflict('absence_not_proven','有签到或授课，或者课次未过结束时间，不得登记缺勤');
    }
    return taught;
}

export function resolveClassVisit(state:State,id:string,expected:number,kind:Outcome,reason:string,
    actor:Actor,now:Minute) {
    const {lesson,field}=locate(state,id,actor);
    expectRevision(field.revision,expected);
    if (field.resolution) {
        conflict('outcome_written','已有出勤决定，不能直接覆盖');
    }
    applicable(state,lesson,field,kind,now);
    field.resolution={kind,by:actor.id,at:now,reason};
    field.revision+=1;
    return field;
}

export function amendUnbilledMark(state:State,id:string,expected:number, stage:number, units:number, note:string,
    actor:Actor,now:Minute) {
    const {lesson,field}=locate(state,id,actor);
    expectRevision(field.revision,expected);
    if (field.resolution || field.marks.at(-1)?.stage!==stage || now>=lesson.end) {
        conflict('correction_bound','仅可更正当前尚未定结果的最后一个授课阶段');
    }
    if (units<1 || units>10000) {
        refuse('stage_units','阶段完成量必须处于 1 到 10000');
    }
    const mark=field.marks.at(-1)!;
    if (mark.by!==actor.id) {
        conflict('mark_owner','仅原记录教练可更正自己的授课凭证');
    }
    const earlier=structuredClone(mark);
    mark.units=units;
    mark.note=note;
    const source=Object.values(state.reports)
        .filter(row=>row.booking===id && row.kind==='teaching' && row.stage===stage
            && row.reporter===actor.id)
        .sort((a,b)=>b.occurredAt-a.occurredAt)[0];
    if (source) {
        source.units=units;
        source.note=note;
        const fact=state.facts[factKey(id,stage)];
        if (fact && (fact.status==='adopted' || fact.status==='confirmed')) {
            fact.adoptedUnits=units;
            fact.units=units;
        }
        materialize(state,find(state.bookings,id,'booking'),lesson);
    }
    field.revision+=1;
    return {record:field,previous:earlier};
}

function closeParticipant(state:State,booking:Booking,lesson:Lesson,actor:Actor,now:Minute) {
    const field=find(state.field,booking.id,'field');
    const outcome=field.resolution;
    if (!outcome) {
        conflict('roster_unresolved','名册上还有未核定结果的学员 ' + booking.id);
    }
    const fraction=applicable(state,lesson,field,outcome.kind,now);
    lockBookingFacts(state,booking.id);
    return issueInvoice(state,booking,outcome.kind==='absent'?'absent':'teaching',
        outcome.kind==='absent'?booking.quote.noShowBps:fraction,actor,now);
}

export function closeClass(state:State,id:string,expected:number,actor:Actor,now:Minute) {
    const lesson=find(state.lessons,id,'lesson');
    actingCoach(lesson,actor);
    expectRevision(lesson.rosterRevision,expected);
    if (lesson.status!=='running' || now<lesson.end) {
        conflict('close_window','仅可结清已过计划结束时间的开课班次');
    }
    const entries=participants(state,id,now).filter(item=>item.status==='enrolled');
    const invoices=entries.map(item=>closeParticipant(state,item,lesson,actor,now));
    lesson.status='closed';
    lesson.closedAt=now;
    lesson.rosterRevision+=1;
    return {lesson,invoices};
}

export function unfinished(state:State,lesson:Lesson) {
    if (lesson.status!=='running') {
        return [];
    }
    return Object.values(state.bookings).filter(item=>item.lesson===lesson.id && item.status==='enrolled')
        .map(item=>find(state.field,item.id,'field'))
        .filter(row=>!row.resolution)
        .map(row=>({booking:row.booking, checkedIn:Boolean(row.checkin),
            lastStage:row.marks.at(-1)?.stage ?? -1, completedBps:taughtFraction(state,lesson,row)}));
}
