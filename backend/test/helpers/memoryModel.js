// Mongo-like test double. Unique inserts are atomic; no live database is used.
export function memoryModel() {
  const rows = new Map();
  let sequence = 0;
  const matches = (row, query) => Object.entries(query).every(([key, value]) => {
    if (value && typeof value === "object") {
      if ("$in" in value) return value.$in.includes(row[key]);
      if ("$exists" in value) return (row[key] !== undefined) === value.$exists;
      if ("$gte" in value) return row[key] >= value.$gte;
    }
    return row[key] === value;
  });
  const model = {
    rows,
    async create(data) {
      const row = { _id: String(++sequence), ...data };
      if (rows.has(row._id)) throw Object.assign(new Error("duplicate key"), { code: 11000 });
      Object.defineProperties(row, {
        save: { value: async () => row },
        toObject: { value: () => ({ ...row }) },
      });
      rows.set(row._id, row);
      return row;
    },
    async find(query = {}) { return [...rows.values()].filter(row => matches(row, query)); },
    async findOne(query) { return (await model.find(query))[0] || null; },
    async findById(_id) { return rows.get(_id) || null; },
    async deleteOne(query) {
      const row = await model.findOne(query);
      if (row) rows.delete(row._id);
    },
    async updateOne(query, update) {
      const row = await model.findOne(query);
      if (row) Object.assign(row, update);
      return row;
    },
    async updateMany(query, update) {
      for (const row of await model.find(query)) Object.assign(row, update);
    },
    async findOneAndUpdate(query, update) { return model.updateOne(query, update); },
    async findByIdAndUpdate(_id, update) { return model.updateOne({ _id }, update); },
    async exists(query) { return !!(await model.findOne(query)); },
  };
  return model;
}
