import { type AccountInfo, type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u64, require } from "typehelm";

export interface Invoice {
  merchant: Pubkey;
  customer: Pubkey;
  due: u64;
  paid: boolean;
}

export function issue(merchant: Mut<Signer>, invoice: Init<Invoice>, systemProgram: SystemProgram, customer: Pubkey, reference: u64, due: u64): void {
  require(due > 0n && customer !== merchant.key, "Check the customer and total");
  invoice.create(merchant, ["invoice", merchant.key, reference]);
  invoice.merchant = merchant.key;
  invoice.customer = customer;
  invoice.due = due;
  invoice.paid = false;
}

// Keep the paid PDA as the receipt so the reference cannot be reused.
export function pay(customer: Mut<Signer>, merchant: Mut<AccountInfo>, invoice: Mut<Invoice>, systemProgram: SystemProgram, amount: u64): void {
  require(customer.key === invoice.customer && merchant.key === invoice.merchant, "Check the payer and recipient");
  require(!invoice.paid && amount === invoice.due, "Check the amount and payment status");
  systemProgram.transfer(customer, merchant, amount);
  invoice.paid = true;
}
