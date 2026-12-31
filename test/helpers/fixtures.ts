import mongoose, { Schema } from 'mongoose';

export const orderSchema = new Schema({
  shopId: { type: String, required: true, index: true },
  customerName: { type: String, required: true, description: 'Customer full name' },
  email: { type: String },
  status: { type: String, enum: ['pending', 'paid', 'refunded'], default: 'pending' },
  total: { type: Number, min: 0, required: true },
  items: [{ name: String, qty: Number, price: Number, costPrice: Number }],
  cardToken: { type: String, select: false },
  internalNote: { type: String },
  createdAt: { type: Date, default: () => new Date() },
});

export function orderModel(connection: typeof mongoose | mongoose.Connection = mongoose, name = 'Order') {
  const conn = connection as any;
  return conn.models[name] ?? conn.model(name, orderSchema);
}

export const seedOrders = [
  { _id: 'o1', shopId: 'shopA', customerName: 'Asha Verma', email: 'asha@example.com', status: 'paid', total: 450, items: [{ name: 'Paneer tikka', qty: 1, price: 450, costPrice: 180 }], cardToken: 'tok_A1', internalNote: 'VIP', createdAt: new Date('2026-12-01T10:00:00Z') },
  { _id: 'o2', shopId: 'shopA', customerName: 'Rohan Das', email: 'rohan@example.com', status: 'pending', total: 120, items: [{ name: 'Chai', qty: 2, price: 60, costPrice: 10 }], cardToken: 'tok_A2', internalNote: 'late payer', createdAt: new Date('2026-12-02T10:00:00Z') },
  { _id: 'o3', shopId: 'shopA', customerName: 'Meera Iyer', email: 'meera@example.com', status: 'paid', total: 900, items: [{ name: 'Thali', qty: 2, price: 450, costPrice: 200 }], cardToken: 'tok_A3', internalNote: '', createdAt: new Date('2026-12-03T10:00:00Z') },
  { _id: 'o4', shopId: 'shopB', customerName: 'Other Shop Customer', email: 'b@example.com', status: 'paid', total: 5000, items: [], cardToken: 'tok_B1', internalNote: 'secret B', createdAt: new Date('2026-12-04T10:00:00Z') },
];
