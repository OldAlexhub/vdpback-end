import { untrustedCrossSite } from '../auth/request-origin.js';
import { reportingPeriod } from '../domain/warehouse-performance.js';
import { currentCalendarDate } from '../domain/pay-cycles.js';
import { directoryPayees } from '../domain/payees.js';
import { contractStatus } from '../domain/profile-contracts.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { validateTermsDate } from '../domain/calculation-revisions.js';
import { reconcileProviderHandovers } from '../domain/provider-handovers.js';
import { approvedForService, onboardingState } from './onboarding.js';
import { openContractRouteCount } from '../domain/contract-route-options.js';
import { WORKSPACE_DIVISION_CODES } from '../domain/workspace-scope.js';
import { digitalPages, digitalTemplates, templateClauses } from './digitalForms.js';
import { documentForm, templatePdf, editTemplateWording, availableTemplate, bundledTemplates, createContract, documentPdf, fail, findContract, findToken, latestTemplates, publicView, requestError, reviewTemplate, signDocument, staffView, templateView, checkVersion, log } from './workflow.js';

export function registerContractingRoutes(app, { requireStaff, database, divisionDirectory, warehouse, sourceSync, now, introVideo, enabledDivisionCodes = null }) {
  const root = '/api/staff/divisions/:divisionId/contracting';
  const activeToken = (state, token) => {
    const contract = findToken(state, token);
    if (enabledDivisionCodes && !enabledDivisionCodes.includes(contract.division.code)) fail('This division is currently paused in Finance.', 404);
    return contract;
  };
  const videoPolicy = async () => { const settings = await database.getSettings?.(); const video = settings?.introVideo; return video ? { ...video, required: video.enabled && video.required, unavailable: video.enabled && !video.videoId } : introVideo; };
  const wrap = (handler) => async (req,res) => { try { await handler(req,res); } catch(error) { const result = requestError(error); res.status(result.status).json({message:result.message}); } };
  const writes = (req,res,next) => { if (untrustedCrossSite(req) || !req.is('application/json')) return res.status(403).json({message:'Use Compass Finance to save contracts.'}); next(); };
  async function division(req) { const value = (await divisionDirectory.listDivisions()).find((row) => row.id === req.params.divisionId); if (!value) fail('Division not found.',404); return value; }
  async function directory(div) { const period = reportingPeriod({},now(),div.serviceType); const rows = await warehouse.directory(div.id,period,period); if (!rows) fail('The division directory is unavailable.',503); return rows; }
  const profile = (rows, payee) => rows[payee.type === 'provider' ? 'providers' : 'operators']?.find(item => item.id === payee.id);
  function requireServiceApproval(rows, payee) {
    if (!approvedForService(profile(rows, payee))) fail('This profile must be Approved for Service in Compass before preparing a contract.', 409);
  }
  function refreshDirectory(div) {
    warehouse.refresh?.(div.id);
    return sourceSync ? sourceSync.fresh(() => directory(div)) : directory(div);
  }
  async function routeCount(div, refresh) {
    try { return openContractRouteCount(await warehouse.contractRoutes(div.id, refresh)); }
    catch { return null; } // Profile access remains available if Division Needs is unavailable.
  }
  const pending = new Map();
  async function seed(div) {
    if (!pending.has(div.code)) pending.set(div.code,(async () => {
      const existing = await database.getContractingState(); const added = await bundledTemplates(div,existing.templates);
      if (added.length) await database.updateContracting((state) => {
        // Recheck for concurrent reviews and seeding inside the project transaction.
        if (WORKSPACE_DIVISION_CODES.includes(div.code)) state.templates.push(...digitalTemplates(state.templates, div.code));
        else state.templates.push(...added.filter((row) => !state.templates.some((old) => old.family === row.family)));
      });
    })().finally(()=>pending.delete(div.code)));
    await pending.get(div.code);
  }
  app.get(root,requireStaff,wrap(async(req,res) => {
    const div = await division(req);
    const onboarding = req.query.view === 'onboarding', refresh = req.query.refresh === 'true';
    const [rows, openRouteCount] = await Promise.all([
      refresh ? refreshDirectory(div) : directory(div),
      onboarding ? routeCount(div, refresh) : undefined,
    ]);
    await reconcileProviderHandovers(database, div, rows, now());
    const state = await database.getContractingState();
    const payees = directoryPayees(rows, div);
    const profileCounts = onboarding ? { total:payees.length, operating:payees.filter(row => row.hasOperations).length } : undefined;
    res.json({ today:currentCalendarDate(now()), openRouteCount, profileCounts, payees:payees.map((row) => {
      const source = profile(rows, row);
      return {...row,phone:source?.mobile || '',signerName:row.type === 'provider' ? source?.manager || '' : row.name,onboarding:onboardingState(state,div,row,source),status:contractStatus(state.library,state.revisions,div,row,currentCalendarDate(now()))};
    }).filter(row => !onboarding || row.onboarding.stage === 'ready_to_prepare'), contracts:state.contracts.filter((row)=>row.division.id===div.id).map((row)=>({ id:row.id,number:row.number,payee:row.payee,contractor:row.contractor,status:row.status,effectiveDate:row.effectiveDate,updatedAt:row.updatedAt,profileSync:row.profileSync })) });
  }));
  app.get(root+'/templates',requireStaff,wrap(async(req,res) => {
    const div=await division(req);
    await seed(div);
    const state=await database.getContractingState();
    const templates=latestTemplates(state.templates,div).map(row=>({
      ...templateView(row),
      versions:state.templates.filter(item=>item.family===row.family && availableTemplate(item,div))
        .sort((a,b)=>b.version-a.version).map(({id,version,createdAt,publication,formHash,pageCount})=>
          ({id,version,createdAt,formHash,pageCount,by:publication?.by,kind:publication?.kind,
            summary:publication?.summary,clauses:publication?.clauses})),
    }));
    res.json({templates,engines:calculationEngineView(state.library,div,{revisions:state.revisions,on:currentCalendarDate(now()),today:currentCalendarDate(now())})});
  }));
  app.get(root+'/prepare',requireStaff,wrap(async(req,res) => {
    const div=await division(req), rows=await directory(div), payee=directoryPayees(rows,div).find(row=>row.key===req.query.payeeKey);
    if(!payee)fail('Choose a provider or independent operator in this division.',404);
    requireServiceApproval(rows, payee);
    const today=currentCalendarDate(now()), on=validateTermsDate(req.query.on || today);
    if(on<today)fail('Choose today or a future effective date.');
    await seed(div);const state=await database.getContractingState();
    const contractRoutes=await warehouse.contractRoutes(div.id,req.query.refresh==='true');
    if(!contractRoutes)fail('Division Needs is unavailable. Try again.',503);
    res.json({today,on,payee,contractRoutes,openRouteCount:openContractRouteCount(contractRoutes),templates:latestTemplates(state.templates,div).map(templateView),view:calculationEngineView(state.library,div,{revisions:state.revisions,on,today,providerId:payee.type==='provider'?payee.id:null,operatorId:payee.type==='operator'?payee.id:null})});
  }));
  app.get([root+'/templates/:id/pdf',root+'/templates/:id/form'],requireStaff,wrap(async(req,res) => {
    const div=await division(req), state=await database.getContractingState();
    const row=state.templates.find(item=>item.id===req.params.id&&availableTemplate(item,div));
    if (!row) fail('Template not found.',404);
    if (req.path.endsWith('/form')) return res.json({pages:digitalPages(row),clauses:templateClauses(row)});
    res.type('pdf').set('Content-Disposition','inline').send(await templatePdf(row));
  }));
  app.post(root+'/templates',requireStaff,(req,res)=>res.status(410).json({message:'Document uploads are disabled. Prepare contracts digitally using the built-in templates.'}));
  app.post(root+'/templates/:id/review',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>reviewTemplate(state,div,req.params.id,req.body,now(),req.session.user))); }));
  app.post(root+'/templates/:id/wording/review',requireStaff,writes,wrap(async(req,res)=>{
    const div=await division(req);
    res.json(editTemplateWording(await database.getContractingState(),div,req.params.id,req.body,now(),req.session.user,true));
  }));
  app.post(root+'/templates/:id/wording',requireStaff,writes,wrap(async(req,res)=>{
    const div=await division(req);
    res.json(await database.updateContracting(state=>
      editTemplateWording(state,div,req.params.id,req.body,now(),req.session.user)));
  }));
  app.post(root+'/contracts',requireStaff,writes,wrap(async(req,res)=>{
    const policy=await videoPolicy(),div=await division(req),rows=await refreshDirectory(div),payee=directoryPayees(rows,div).find((row)=>row.key===req.body.payeeKey);
    if(!payee)fail('Choose a provider or independent operator in this division.');
    requireServiceApproval(rows, payee);
    const hasSchedule=Array.isArray(req.body.documents)&&req.body.documents.some(row=>row?.branch==='schedulea');
    const contractRoutes=hasSchedule ? await warehouse.contractRoutes(div.id,true) : null;
    if(hasSchedule&&!contractRoutes)fail('Division Needs is unavailable. Try again.',503);
    res.status(201).json(await database.updateContracting((state)=>createContract(state,div,payee,req.body,req.session.user,now(),policy,contractRoutes)));
  }));
  app.get(root+'/contracts/:id',requireStaff,wrap(async(req,res)=>{const div=await division(req),state=await database.getContractingState();res.json(staffView(findContract(state,div.id,req.params.id))); }));
  app.post(root+'/contracts/:id/void',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>{const c=findContract(state,div.id,req.params.id);checkVersion(c,req.body);if(c.status==='completed')fail('Completed contracts are retained. Create a new contract for changes.');c.status='voided';log(c,req.session.user.displayName || req.session.user.username,'withdrawn',now());return staffView(c);})); }));
  app.post(root+'/contracts/:id/documents/:docId/countersign',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>signDocument(state,findContract(state,div.id,req.params.id),req.params.docId,'countersigner',req.body,req.session.user,now(),req))); }));
  async function sendDocument(req,res,state,contract) {
    const doc=contract.documents.find(row=>row.id===req.params.docId);
    if (!doc) fail('Document not found.',404);
    res.set('Cache-Control','private, no-store').set('Referrer-Policy','no-referrer');
    if (req.path.endsWith('/form')) {
      if (Number(req.query.version)!==contract.version) fail('The contract changed. Refresh it before continuing.',409);
      return res.json(documentForm(contract,doc));
    }
    res.type('pdf').set('Content-Disposition','inline').send(await documentPdf(state,contract,doc));
  }
  app.get([root+'/contracts/:id/documents/:docId/pdf',root+'/contracts/:id/documents/:docId/form'],requireStaff,wrap(async(req,res)=>{
    const div=await division(req),state=await database.getContractingState();
    await sendDocument(req,res,state,findContract(state,div.id,req.params.id));
  }));
  const signing='/api/contract-sign/:token';
  app.get(signing,wrap(async(req,res)=>res.json(publicView(activeToken(await database.getContractingState(),req.params.token),await videoPolicy()))));
  app.post(signing+'/documents/:docId/sign',writes,wrap(async(req,res)=>{const policy=await videoPolicy();res.json(await database.updateContracting((state)=>{const c=activeToken(state,req.params.token);return signDocument(state,c,req.params.docId,'contractor',req.body,{id:'contractor',displayName:c.contractor.signerName},now(),req,policy);}));}));
  app.get([signing+'/documents/:docId/pdf',signing+'/documents/:docId/form'],wrap(async(req,res)=>{
    const state=await database.getContractingState();
    await sendDocument(req,res,state,activeToken(state,req.params.token));
  }));
}
