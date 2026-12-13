const mongoose = require('mongoose');

const supportTicketSchema = new mongoose.Schema({
  ticketId: { type: String, unique: true, sparse: true },
  ticketNumber: { type: String, default: '' },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  userName: { type: String, default: '' },
  userEmail: { type: String, default: '' },
  userPhone: { type: String, default: '' },
  category: { type: String, default: 'General' },
  subject: { type: String, required: true, default: 'General Inquiry' },
  message: { type: String, required: true },
  status: { type: String, enum: ['Open', 'Resolved', 'Closed'], default: 'Open' },
  reply: { type: String, default: '' },
  repliedAt: { type: Date }
}, { timestamps: true });

supportTicketSchema.pre('validate', function () {
  if (!this.ticketId && this.ticketNumber) {
    this.ticketId = this.ticketNumber;
  }
  if (!this.ticketNumber && this.ticketId) {
    this.ticketNumber = this.ticketId;
  }
  if (!this.ticketId && !this.ticketNumber) {
    const code = `TKT-${Date.now().toString().slice(-6)}`;
    this.ticketId = code;
    this.ticketNumber = code;
  }
});

module.exports = mongoose.model('SupportTicket', supportTicketSchema);
