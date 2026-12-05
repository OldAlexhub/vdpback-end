import { untrustedCrossSite } from '../auth/request-origin.js';
import express from 'express';
import { reportingPeriod } from '../domain/warehouse-performance.js';
import { currentCalendarDate } from '../domain/pay-cycles.js';
import { directoryPayees } from '../domain/payees.js';
import { contractStatus } from '../domain/profile-contracts.js';
import { calculationEngineView } from '../domain/calculation-engine.js';
import { reconcileProviderHandovers } from '../domain/provider-handovers.js';
import { availableTemplate, bundledTemplates, createContract, documentPdf, fail, findContract, findToken, latestTemplates, publicView, requestError, reviewTemplate, signDocument, staffView, templateView, uploadTemplate, checkVersion, log } from './workflow.js';

export function registerContractingRoutes(app, { requireStaff, database, divisionDirectory, warehouse, now, introVideo }) {
  const root = '/api/staff/divisions/:divisionId/contracting';
  const videoPolicy = async () => { const settings = await database.getSettings?.(); const video = settings?.introVideo; return video ? { ...video, required: video.enabled && video.required, unavailable: video.enabled && !video.videoId } : introVideo; };
  const wrap = (handler) => async (req,res) => { try { await handler(req,res); } catch(error) { const result = requestError(error); res.status(result.status).json({message:result.message}); } };
  const writes = (req,res,next) => { if (untrustedCrossSite(req) || !(req.is('application/json') || req.is('application/pdf'))) return res.status(403).json({message:'Use Compass Finance to save contracts.'}); next(); };
  async function division(req) { const value = (await divisionDirectory.listDivisions()).find((row) => row.id === req.params.divisionId); if (!value) fail('Division not found.',404); return value; }
  async function directory(div) { const period = reportingPeriod({},now(),div.serviceType); const rows = await warehouse.directory(div.id,period,period); if (!rows) fail('The division directory is unavailable.',503); return rows; }
  const pending = new Map();
  async function seed(div) {
    if (!pending.has(div.code)) pending.set(div.code,(async () => {
      const existing = await database.getContractingState(); const added = await bundledTemplates(div,existing.templates);
      if (added.length) await database.updateContracting((state) => { state.templates.push(...added.filter((row) => !state.templates.some((old) => old.family === row.family))); });
    })().finally(()=>pending.delete(div.code)));
    await pending.get(div.code);
  }
  app.get(root,requireStaff,wrap(async(req,res) => {
    const div = await division(req); const rows = await directory(div);
    await reconcileProviderHandovers(database, div, rows, now());
    const state = await database.getContractingState();
    res.json({ today:currentCalendarDate(now()), payees:directoryPayees(rows,div).map((row) => {
      const source = rows[row.type === 'provider' ? 'providers' : 'operators']?.find((item) => item.id === row.id);
      return {...row,phone:source?.mobile || '',status:contractStatus(state.library,state.revisions,div,row,currentCalendarDate(now()))};
    }), contracts:state.contracts.filter((row)=>row.division.id===div.id).map((row)=>({ id:row.id,number:row.number,payee:row.payee,contractor:row.contractor,status:row.status,effectiveDate:row.effectiveDate,updatedAt:row.updatedAt,profileSync:row.profileSync })) });
  }));
  app.get(root+'/templates',requireStaff,wrap(async(req,res) => { const div=await division(req);await seed(div);const state=await database.getContractingState();res.json({templates:latestTemplates(state.templates,div).map(templateView),engines:calculationEngineView(state.library,div,{revisions:state.revisions,on:currentCalendarDate(now()),today:currentCalendarDate(now())})}); }));
  app.get(root+'/templates/:id/pdf',requireStaff,wrap(async(req,res) => { const div=await division(req);const state=await database.getContractingState();const row=state.templates.find((item)=>item.id===req.params.id&&availableTemplate(item,div));if(!row)fail('Template not found.',404);res.type('pdf').set('Content-Disposition','inline').send(Buffer.from(row.file,'base64')); }));
  app.post(root+'/templates',requireStaff,writes,express.raw({type:'application/pdf',limit:'10mb'}),wrap(async(req,res)=>{const div=await division(req);const saved=await database.updateContracting((state)=>uploadTemplate(state,div,req.query,req.body,req.session.user,now()));res.status(201).json(saved); }));
  app.post(root+'/templates/:id/review',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>reviewTemplate(state,div,req.params.id,req.body,now()))); }));
  app.post(root+'/contracts',requireStaff,writes,wrap(async(req,res)=>{const policy=await videoPolicy(),div=await division(req),rows=await directory(div),payee=directoryPayees(rows,div).find((row)=>row.key===req.body.payeeKey);if(!payee)fail('Choose a provider or independent operator in this division.');res.status(201).json(await database.updateContracting((state)=>createContract(state,div,payee,req.body,req.session.user,now(),policy))); }));
  app.get(root+'/contracts/:id',requireStaff,wrap(async(req,res)=>{const div=await division(req),state=await database.getContractingState();res.json(staffView(findContract(state,div.id,req.params.id))); }));
  app.post(root+'/contracts/:id/void',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>{const c=findContract(state,div.id,req.params.id);checkVersion(c,req.body);if(c.status==='completed')fail('Completed contracts are retained. Create a new contract for changes.');c.status='voided';log(c,req.session.user.displayName || req.session.user.username,'withdrawn',now());return staffView(c);})); }));
  app.post(root+'/contracts/:id/documents/:docId/countersign',requireStaff,writes,wrap(async(req,res)=>{const div=await division(req);res.json(await database.updateContracting((state)=>signDocument(state,findContract(state,div.id,req.params.id),req.params.docId,'countersigner',req.body,req.session.user,now(),req))); }));
  app.get(root+'/contracts/:id/documents/:docId/pdf',requireStaff,wrap(async(req,res)=>{const div=await division(req),state=await database.getContractingState(),c=findContract(state,div.id,req.params.id),doc=c.documents.find((row)=>row.id===req.params.docId);if(!doc)fail('Document not found.',404);res.type('pdf').set('Content-Disposition','inline').send(await documentPdf(state,c,doc)); }));
  const signing='/api/contract-sign/:token';
  app.get(signing,wrap(async(req,res)=>res.json(publicView(findToken(await database.getContractingState(),req.params.token),await videoPolicy()))));
  app.post(signing+'/documents/:docId/sign',writes,wrap(async(req,res)=>{const policy=await videoPolicy();res.json(await database.updateContracting((state)=>{const c=findToken(state,req.params.token);return signDocument(state,c,req.params.docId,'contractor',req.body,{id:'contractor',displayName:c.contractor.signerName},now(),req,policy);}));}));
  app.get(signing+'/documents/:docId/pdf',wrap(async(req,res)=>{const state=await database.getContractingState(),c=findToken(state,req.params.token),doc=c.documents.find((row)=>row.id===req.params.docId);if(!doc)fail('Document not found.',404);res.type('pdf').set('Content-Disposition','inline').set('Referrer-Policy','no-referrer').send(await documentPdf(state,c,doc)); }));
}
