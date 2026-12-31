// A small restaurant "orders" model used by the examples.
import mongoose, { Schema } from 'mongoose';

const orderSchema = new Schema(
  {
    shopId: { type: String, required: true, index: true },
    customerName: { type: String, required: true, description: 'Customer full name' },
    phone: { type: String },
    status: { type: String, enum: ['pending', 'paid', 'refunded'], default: 'pending' },
    total: { type: Number, min: 0, required: true, description: 'Order total in INR' },
    items: [{ name: String, qty: Number, price: Number, costPrice: Number }],
    cardToken: { type: String, select: false },
    internalNote: String,
  },
  { timestamps: true },
);

export const Order = mongoose.models.Order ?? mongoose.model('Order', orderSchema);

export async function seed() {
  if ((await Order.countDocuments()) > 0) return;
  await Order.insertMany([
    { shopId: 'shop-1', customerName: 'Asha Verma', phone: '+91 90000 00001', status: 'paid', total: 450, items: [{ name: 'Paneer tikka', qty: 1, price: 450, costPrice: 180 }], cardToken: 'tok_1', internalNote: 'VIP' },
    { shopId: 'shop-1', customerName: 'Rohan Das', phone: '+91 90000 00002', status: 'pending', total: 120, items: [{ name: 'Chai', qty: 2, price: 60, costPrice: 10 }], cardToken: 'tok_2' },
    { shopId: 'shop-1', customerName: 'Meera Iyer', phone: '+91 90000 00003', status: 'paid', total: 900, items: [{ name: 'Thali', qty: 2, price: 450, costPrice: 200 }], cardToken: 'tok_3' },
    { shopId: 'shop-2', customerName: 'Someone Else', phone: '+44 7000 000000', status: 'paid', total: 5000, items: [], cardToken: 'tok_4', internalNote: 'other shop' },
  ]);
}
