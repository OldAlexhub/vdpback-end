import { isDeepStrictEqual } from 'node:util';

export function modelMongo() {
  const tables = new Map(), reads = [], writes = []; let queue = Promise.resolve();
  const at = (row, path) => path.split('.').reduce((value, key) => value?.[key], row);
  const compare = (value, wanted) => wanted && typeof wanted === 'object' && !Array.isArray(wanted) ? Object.entries(wanted).every(([op, operand]) => {
    if (op === '$ne') return !isDeepStrictEqual(value, operand);
    if (op === '$in') return operand.includes(value);
    if (op === '$exists') return (value !== undefined) === operand;
    return isDeepStrictEqual(value, wanted);
  }) : isDeepStrictEqual(value, wanted);
  const matches = (row, query) => Object.entries(query).every(([key, value]) => key === '$or' ? value.some(item => matches(row, item)) : compare(at(row, key), value));
  const table = (name, session) => { const scope = session?.tables || tables; if (!scope.has(name)) scope.set(name, new Map()); return scope.get(name); };
  const collection = name => ({
    find(query = {}, options = {}) {
      let sorting, limit; const entry = { name, query, options }; reads.push(entry);
      const values = () => {
        let rows = [...table(name, options.session).values()].filter(row => matches(row, query));
        if (sorting) { const [field, direction] = Object.entries(sorting)[0]; rows.sort((a,b)=>at(a,field) > at(b,field) ? direction : at(a,field) < at(b,field) ? -direction : 0); }
        if (limit) rows = rows.slice(0, limit);
        entry.ids = rows.map(row=>row._id);
        if (options.projection) rows = rows.map(row=>Object.fromEntries(Object.keys(options.projection).filter(key=>options.projection[key]===1 && Object.hasOwn(row,key)).map(key=>[key,row[key]])));
        return structuredClone(rows);
      };
      return { sort(value) { sorting=value; return this; }, limit(value) { limit=value; return this; }, batchSize() { return this; },
        async toArray() { return values(); }, async close() {}, async *[Symbol.asyncIterator]() { yield* values(); } };
    },
    async findOne(query, options = {}) { return structuredClone([...table(name,options.session).values()].find(row=>matches(row,query)) || null); },
    async createIndex() {},
    async insertOne(row, options = {}) {
      const rows=table(name,options.session); if (rows.has(row._id)) throw Object.assign(new Error('duplicate'),{code:11000});
      writes.push({name,kind:'insert',id:row._id}); rows.set(row._id,structuredClone(row)); return {insertedId:row._id};
    },
    async updateOne(query, update, options = {}) {
      const rows=table(name,options.session), existing=[...rows.values()].find(row=>matches(row,query));
      if (!existing && !options.upsert) return {matchedCount:0};
      if (!existing && rows.has(query._id)) throw Object.assign(new Error('duplicate'),{code:11000});
      const row={...(existing||{_id:query._id,...update.$setOnInsert}),...update.$set};
      for (const [key,value] of Object.entries(update.$inc||{})) row[key]=(row[key]||0)+value;
      writes.push({name,kind:'update',id:row._id}); rows.set(row._id,structuredClone(row)); return {matchedCount:existing?1:0,upsertedCount:existing?0:1};
    },
    async replaceOne(query,row,options={}) {
      const rows=table(name,options.session), existing=[...rows.values()].find(value=>matches(value,query));
      if (!existing && !options.upsert) return {matchedCount:0};
      if (!existing && rows.has(row._id)) throw Object.assign(new Error('duplicate'),{code:11000});
      writes.push({name,kind:'replace',id:row._id}); rows.set(row._id,structuredClone(row)); return {matchedCount:existing?1:0,upsertedCount:existing?0:1};
    },
    async deleteOne(query,options={}) { const rows=table(name,options.session), old=[...rows.values()].find(row=>matches(row,query)); if(old)rows.delete(old._id); writes.push({name,kind:'delete',id:old?._id}); return {deletedCount:old?1:0}; },
    async bulkWrite(operations,options={}) { for (const op of operations) {
      if(op.insertOne)await collection(name).insertOne(op.insertOne.document,options);
      if(op.replaceOne)await collection(name).replaceOne(op.replaceOne.filter,op.replaceOne.replacement,{...options,upsert:op.replaceOne.upsert});
      if(op.updateOne)await collection(name).updateOne(op.updateOne.filter,op.updateOne.update,{...options,upsert:op.updateOne.upsert});
      if(op.deleteOne)await collection(name).deleteOne(op.deleteOne.filter,options);
    } },
  });
  const db = {collection};
  const createClient = () => ({ async connect(){},async close(){},db(){return db;},startSession(){return {
    async withTransaction(fn) { const work=queue.then(async()=>{this.tables=structuredClone(tables);const result=await fn();tables.clear();for(const [key,value]of this.tables)tables.set(key,value);return result;});queue=work.catch(()=>{});return work; },async endSession(){},
  };} });
  return {tables,reads,writes,db,createClient};
}
