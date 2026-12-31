import { aggregate, find } from 'mingo';
import type { Schema } from 'mongoose';

/**
 * A stand-in for a Mongoose model that runs queries in memory with mingo, so the
 * tool logic can be tested without a MongoDB server. Every method that could delete
 * data is a trap: calling it fails the test.
 */
export function fakeModel(modelName: string, schema: Schema, docs: Record<string, any>[]) {
  const data: Record<string, any>[] = structuredClone(docs);
  const calls: string[] = [];
  const deleteCalls: string[] = [];
  const clone = <T>(v: T): T => structuredClone(v);
  const chain = (fn: () => unknown) => {
    const c: any = { lean: () => c, option: () => c, exec: async () => fn() };
    return c;
  };
  const trap = (name: string) => () => {
    deleteCalls.push(name);
    throw new Error(`${name} must never be called`);
  };
  let nextId = 1;

  const model: any = {
    modelName,
    schema,
    find(filter?: any, projection?: any, opts?: any) {
      if (filter === undefined) return {};
      calls.push('find');
      return chain(() => {
        let cur = find(data, filter, projection);
        if (opts?.sort) cur = cur.sort(opts.sort);
        if (opts?.skip) cur = cur.skip(opts.skip);
        if (opts?.limit) cur = cur.limit(opts.limit);
        return clone(cur.all());
      });
    },
    findOne(filter: any, projection?: any) {
      calls.push('findOne');
      return chain(() => clone(find(data, filter, projection).limit(1).all()[0] ?? null));
    },
    countDocuments(filter: any) {
      calls.push('countDocuments');
      return chain(() => find(data, filter).all().length);
    },
    aggregate(pipeline: any[]) {
      calls.push('aggregate');
      return chain(() => clone(aggregate(data, pipeline)));
    },
    findOneAndUpdate(filter: any, update: any, opts: any) {
      calls.push('findOneAndUpdate');
      return chain(() => {
        const match = find(data, filter, { _id: 1 }).limit(1).all()[0] as any;
        if (!match) return null;
        const target = data.find((d) => d._id === match._id)!;
        for (const [k, v] of Object.entries(update.$set ?? {})) target[k] = clone(v);
        return clone(find(data, { _id: match._id }, opts?.projection).all()[0]);
      });
    },
    async create(doc: any) {
      calls.push('create');
      const created = { _id: `new${nextId++}`, ...clone(doc) };
      data.push(created);
      return { toObject: () => clone(created) };
    },
    deleteOne: trap('deleteOne'),
    deleteMany: trap('deleteMany'),
    findOneAndDelete: trap('findOneAndDelete'),
    findByIdAndDelete: trap('findByIdAndDelete'),
    findOneAndReplace: trap('findOneAndReplace'),
    replaceOne: trap('replaceOne'),
    updateMany: trap('updateMany'),
    bulkWrite: trap('bulkWrite'),
    collection: { drop: trap('collection.drop'), deleteMany: trap('collection.deleteMany') },
    db: { dropDatabase: trap('db.dropDatabase'), dropCollection: trap('db.dropCollection') },
  };
  return { model, data, calls, deleteCalls };
}
