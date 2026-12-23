/**
 * Mergers and acquisitions. The client's shares are exchanged for shares in
 * the acquirer, for cash, or for both. Shares move lot by lot with their cost
 * and purchase dates; cash is booked as a sale of the part of the cost it
 * paid for. See lot-transfer.processor.ts.
 *
 * How the cost divides between shares and cash is published by the issuer. It
 * is never guessed here: a mixed merger will not run until it is entered.
 */
import { Injectable } from '@nestjs/common';
import { mergerTermsOf, planTransfer } from './lot-transfer.processor';
import type { CorporateActionProcessor, PlannedClientChange, ProcessorContext } from './processor.interface';

@Injectable()
export class MergerProcessor implements CorporateActionProcessor {
  readonly name = 'MergerProcessor';

  plan(context: ProcessorContext): PlannedClientChange[] {
    const terms = mergerTermsOf(context.action);
    return context.holdings.filter((h) => h.quantity > 1e-9).map((h) => planTransfer(h, context, terms));
  }
}
