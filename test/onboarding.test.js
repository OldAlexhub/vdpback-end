import test from 'node:test';
import assert from 'node:assert/strict';
import { onboardingState } from '../contracting/onboarding.js';
import { buildWarehouseSnapshot } from '../domain/warehouse-performance.js';
import { payeeDirectory } from '../domain/payees.js';

const division = { id: 'division', code: 'DIV_13' }, payee = { type: 'provider', id: 'provider', hasOperations: false };
const state = () => ({ contracts: [], revisions: [] });
const source = status => ({ roster: { linked: true, status } });

test('linked onboarding profiles stage before trips without treating existing terms or archived records as new', () => {
  for (const status of ['APPROVED FOR SERVICE',' Approved for Service ']) assert.equal(onboardingState(state(),division,payee,source(status)).stage,'ready_to_prepare');
  for (const status of ['REGISTRATION','LICENSING','ONBOARDING','COMPLIANCE REVIEW','DOT SCREENING','APPROVED FOR CHO (CLIENT HOSTED)','APPROVED FOR LEASING','IN-SERVICE','ARCHIVED','TERMINATED','UNKNOWN','CONFLICT','OUT OF SERVICE']) assert.equal(onboardingState(state(),division,payee,source(status)).stage,'profile_setup');
  assert.equal(onboardingState(state(),division,payee,null).stage,'profile_setup');
  assert.equal(onboardingState(state(),division,{...payee,hasOperations:true},source('APPROVED FOR SERVICE')).stage,'profile_setup');
  assert.equal(onboardingState(state(),division,payee,{roster:{linked:false,status:'APPROVED FOR SERVICE'}}).stage,'profile_setup');
  const entered=state();entered.revisions=[{divisionId:division.id,providerId:payee.id}];
  assert.equal(onboardingState(entered,division,payee,source('APPROVED FOR SERVICE')).stage,'profile_setup');
  entered.revisions=[{divisionId:division.id,operatorId:payee.id}];
  assert.equal(onboardingState(entered,division,payee,source('APPROVED FOR SERVICE')).stage,'ready_to_prepare','typed provider and operator identities stay separate');
});

test('signing stages follow stored contracts even after operations begin', () => {
  const current=state();const contract={id:'contract',division,payee,createdAt:'2026-12-07',status:'awaiting_contractor'};current.contracts=[contract];
  assert.deepEqual(onboardingState(current,division,{...payee,hasOperations:true},null),{stage:'awaiting_contractor',contractId:'contract'});
  contract.status='completed';contract.profileSync={status:'needs_review'};
  assert.equal(onboardingState(current,division,payee,null).stage,'needs_review');
  contract.profileSync.status='applied';assert.equal(onboardingState(current,division,payee,null).stage,'completed');
  contract.status='voided';assert.equal(onboardingState(current,division,payee,source('APPROVED FOR SERVICE')).stage,'ready_to_prepare');
});

test('linked providers with no operators or trips remain available for digital onboarding only in their division', () => {
  const raw={division:{_id:'division',code:'DIV_13',type:'standard'},operators:[],vehicles:[],providers:[{_id:'new-provider',name:'New Provider'},{_id:'foreign',name:'Foreign'}],entries:[],issues:[],routes:[],uberDays:[],
    rosterStates:[{kind:'provider',entityId:'new-provider',division:'division',status:'ONBOARDING',reconciliation:'linked'},{kind:'provider',entityId:'foreign',division:'other',status:'ONBOARDING',reconciliation:'linked'}]};
  const result=payeeDirectory(buildWarehouseSnapshot(raw,{from:'2026-10-01',to:'2026-12-07'}));
  assert.equal(result.providers.length,1);assert.equal(result.providers[0].hasTripData,false);assert.equal(result.payees[0].hasOperations,false);
  assert.equal(result.providers[0].roster.status,'ONBOARDING');
});
