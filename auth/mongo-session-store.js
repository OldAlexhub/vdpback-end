import session from 'express-session';
import { createHash } from 'node:crypto';

export class MongoSessionStore extends session.Store {
  constructor(collection) { super(); this.collection = collection; }
  key(sid) { return createHash('sha256').update(sid).digest('hex'); }
  get(sid, callback) {
    this.collection.findOne({ _id: this.key(sid), expiresAt: { $gt: new Date() } })
      .then(row => callback(null, row ? JSON.parse(row.value) : null)).catch(callback);
  }
  set(sid, value, callback = () => {}) {
    this.collection.updateOne({ _id: this.key(sid) }, { $set: { value: JSON.stringify(value), expiresAt: this.expiry(value) } }, { upsert: true }).then(() => callback()).catch(callback);
  }
  touch(sid, value, callback = () => {}) {
    this.collection.updateOne({ _id: this.key(sid) }, { $set: { expiresAt: this.expiry(value) } }).then(() => callback()).catch(callback);
  }
  destroy(sid, callback = () => {}) { this.collection.deleteOne({ _id: this.key(sid) }).then(() => callback()).catch(callback); }
  expiry(value) { return value.cookie?.expires ? new Date(value.cookie.expires) : new Date(Date.now() + 8 * 3600000); }
}
