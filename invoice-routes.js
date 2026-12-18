import { BILLING_FIELDS, METRIC_FIELDS, PDC_FIELDS, InvoiceError, defaultInvoice, invoiceInputWithEvidence, invoicePeriod, calculateInvoice } from './domain/invoicing.js';
import { currentCalendarDate } from './domain/pay-cycles.js';
import { exportInvoice } from './invoicing/export.js';

export function registerInvoiceRoutes(app,{database,divisionDirectory,warehouse,sourceSync,now}) {
  const base='/api/staff/divisions/:divisionId/invoicing';
  const handle=action=>async(request,response)=>{
    try {
      if(!/^[a-f\d]{24}$/i.test(request.params.divisionId))throw new InvoiceError('Choose a valid division.');
      const division=(await divisionDirectory.listDivisions()).find(d=>d.id===request.params.divisionId.toLowerCase());
      if(!division || division.code!=='DIV_13')throw new InvoiceError('Invoicing is available only in Division 13.',404);
      await action(request,response,division);
    }catch(error){response.status(error instanceof InvoiceError?error.status:503).json({message:error instanceof InvoiceError?error.message:'Invoicing is unavailable. Saved versions have been retained.'});}
  };
  const load=async(division,period,refresh=false)=>{
    const today=currentCalendarDate(now()),sourcePeriod={...period,to:period.to>today?today:period.to};
    const action=()=>warehouse.invoicing(division.id,sourcePeriod);
    // Opening and polling reuse the completed reconciliation. Explicit refresh
    // and save still verify current evidence before accounting review is accepted.
    if(refresh)warehouse.refresh?.(division.id);
    const evidence=await (refresh&&sourceSync?sourceSync.fresh(action):action());
    if(!evidence)throw new InvoiceError('Published Pivit data is unavailable for this division.',503);
    return evidence;
  };
  app.get(base,handle(async(req,res,division)=>{
    const today=currentCalendarDate(now()),months=[];
    for(let month='2026-10';month<=today.slice(0,7);){months.push(month);const date=new Date(`${month}-01T00:00:00Z`);date.setUTCMonth(date.getUTCMonth()+1);month=date.toISOString().slice(0,7);}
    res.json({months:months.reverse(),currentMonth:today.slice(0,7),invoices:await database.listInvoices(division.id),billingFields:BILLING_FIELDS,metricFields:METRIC_FIELDS,pdcFields:PDC_FIELDS});
  }));
  app.get(`${base}/source`,handle(async(req,res,division)=>{
    const period=invoicePeriod(req.query.month,now()),evidence=await load(division,period);
    res.json({evidence,input:invoiceInputWithEvidence(defaultInvoice(req.query.month,now()),evidence)});
  }));
  app.post(`${base}/refresh`,handle(async(req,res,division)=>{
    const period=invoicePeriod(req.body?.month,now());
    res.json({evidence:await load(division,period,true)});
  }));
  app.post(base,handle(async(req,res,division)=>{
    const {input,expectedId,sourceHash}=req.body||{};
    if(expectedId!==null&&(typeof expectedId!=='string'||! /^[a-f\d-]{36}$/i.test(expectedId)))throw new InvoiceError('Open an invoice before saving.');
    const period=invoicePeriod(input?.month,now()),evidence=await load(division,period,true);
    if(evidence.refreshComplete===false)throw new InvoiceError('Current source data could not be fully checked. Your draft is retained; retry before saving.',503);
    if(sourceHash!==evidence.hash)throw new InvoiceError('Source data changed. Refresh the source figures and review before saving.',409);
    const calculation=calculateInvoice(input,evidence,now());
    res.status(201).json(await database.saveInvoice(division,calculation,evidence,expectedId,req.session.user,now()));
  }));
  async function download(res,invoice) {
    const bytes = await exportInvoice(invoice);
    const suffix = invoice.version ? '-v'+invoice.version : '';
    const name = 'DIV13-Invoice-'+invoice.input.month+suffix+'.xlsx';
    res.set('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .set('Cache-Control','private, no-store')
      .set('Content-Disposition','attachment; filename="'+name+'"').send(bytes);
  }
  // Downloads do not create an invoice version, submit it or change its review state.
  app.post(base+'/export',handle(async(req,res,division)=>{
    const {input,sourceHash} = req.body || {};
    const period = invoicePeriod(input?.month,now()), evidence = await load(division,period);
    if (!sourceHash || sourceHash !== evidence.hash) throw new InvoiceError('Source figures changed. Refresh before downloading.',409);
    await download(res,{...calculateInvoice(input,evidence,now(),{download:true}),evidence});
  }));
  app.get(`${base}/:id/export`,handle(async(req,res,division)=>{
    const saved=await database.getInvoice(division.id,req.params.id);
    if(!saved)throw new InvoiceError('Invoice version not found.',404);
    await download(res,saved);
  }));
  app.get(`${base}/:id`,handle(async(req,res,division)=>{
    const saved=await database.getInvoice(division.id,req.params.id);
    if(!saved)throw new InvoiceError('Invoice version not found.',404);
    res.json(saved);
  }));
}
