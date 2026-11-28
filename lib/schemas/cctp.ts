import { z } from 'zod';
import { CCTP_CHAIN_KEYS } from '@/config/cctp';
import { isValidStellarRecipient } from '@/lib/cctp/encode';

/** Stellar account (G…), muxed account (M…) or contract (C…), checksum included. */
export const CctpRecipientSchema = z
  .string()
  .max(69)
  .refine((value) => isValidStellarRecipient(value), 'Invalid Stellar address');

/** Registers a burn. The hash is all the server needs; the recipient is checked against it. */
export const CctpRegisterSchema = z.object({
  chain: z.enum(CCTP_CHAIN_KEYS as [string, ...string[]]),
  burnTxHash: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/, 'Invalid transaction hash')
    .transform((value) => value.toLowerCase()),
  recipient: CctpRecipientSchema,
});

export type CctpRegisterInput = z.infer<typeof CctpRegisterSchema>;

/** `?address=` of the transfer list. */
export const CctpListQuerySchema = z.object({ address: CctpRecipientSchema });

/** Prisma cuid of a CctpTransfer row. */
export const CctpTransferIdSchema = z.string().regex(/^[a-z0-9]{20,32}$/, 'Invalid transfer id');
