import { randomUUID } from 'node:crypto';
import { InvoiceError } from '../domain/invoicing.js';

// Compact division index, monthly heads, and immutable bodies are separate
// project keys. Listing invoices never loads all historical workbook bodies.
export function invoiceStore(read, update) {
  const indexKey = division => `invoiceIndex:${division}`;
  const headKey = (division,month) => `invoiceHead:${division}:${month}`;
  const bodyKey = (division,id) => `invoiceBody:${division}:${id}`;
  return {
    async listInvoices(division) { return (await read([indexKey(division)]))[indexKey(division)] || []; },
    async getInvoice(division,id) { return (await read([bodyKey(division,id)]))[bodyKey(division,id)] || null; },
    async saveInvoice(division,calculation,evidence,expectedId,actor,now) {
      const id=randomUUID(), index=indexKey(division.id), head=headKey(division.id,calculation.input.month), body=bodyKey(division.id,id);
      let saved;
      await update(current=>{
        if((current[head]?.id||null)!==expectedId)throw new InvoiceError('This month has a newer invoice version. Reopen it before saving.',409);
        const version=(current[head]?.version||0)+1;
        saved={...calculation,id,version,division:{id:division.id,code:division.code,name:division.name},evidence,
          createdAt:now.toISOString(),createdBy:{id:actor.id,name:actor.displayName||actor.username}};
        const summary={id,month:calculation.input.month,invoiceNumber:calculation.input.invoiceNumber,version,ready:calculation.ready,
          totalCents:calculation.totalCents,createdAt:saved.createdAt,createdBy:saved.createdBy.name};
        return {...current,[body]:saved,[head]:summary,[index]:[...(current[index]||[]),summary]};
      },[index,head,body]);
      return structuredClone(saved);
    },
  };
}
