import mongoose from 'mongoose';

const projection = { _id: 1, code: 1, name: 1, type: 1, timezone: 1, active: 1 };
const naturalOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const cleanText = (value) => typeof value === 'string' ? value.trim() : '';

// Use the native driver, not Mongoose models: no model initialization,
// collection creation, index creation, migrations, or write operations.
// Only the division read method and connection cleanup leave this module.
export function createDivisionDirectory({
  uri,
  databaseName,
  divisionCodes = null,
  createClient = (connectionString, options) => new mongoose.mongo.MongoClient(connectionString, options),
}) {
  let client;

  return Object.freeze({
    async listDivisions() {
      if (!uri || !databaseName) throw new Error('The source division directory is not configured.');
      client ||= createClient(uri, {
        appName: 'CompassFinance-read-only-divisions',
        retryWrites: false,
        readPreference: 'primary',
        maxPoolSize: 3,
        serverSelectionTimeoutMS: 8000,
        connectTimeoutMS: 8000,
        socketTimeoutMS: 10000,
      });
      const documents = await client.db(databaseName).collection('divisions').find(divisionCodes ? { code: { $in: divisionCodes } } : {}, {
        projection,
        maxTimeMS: 5000,
      }).toArray();

      return documents.map((document) => ({
        id: String(document._id),
        code: cleanText(document.code),
        name: cleanText(document.name) || cleanText(document.code) || 'Unnamed division',
        serviceType: cleanText(document.type).toLowerCase() || 'other',
        timezone: cleanText(document.timezone),
        active: document.active !== false,
      })).sort((left, right) => naturalOrder.compare(left.code || left.name, right.code || right.name)
        || naturalOrder.compare(left.name, right.name)
        || naturalOrder.compare(left.id, right.id));
    },
    async close() {
      if (client) await client.close();
    },
  });
}
