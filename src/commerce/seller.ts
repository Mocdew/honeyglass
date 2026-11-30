import { ERC8183Client, NegotiationHandler } from '@bnbagent/sdk/erc8183';
import { EVMWalletProvider } from '@bnbagent/sdk/wallets';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { CommerceConfig } from './config';

/**
 * Honeyglass sells a single, flat-priced service: one read-only BEP-20 token
 * safety screen. The price does not depend on the task, so a buyer (or the
 * Pokter marketplace probe / hire page) must be able to get a quote by simply
 * asking — without first composing deliverables and quality standards.
 *
 * The SDK's NegotiationRequest, however, hard-requires `task_description` and a
 * `terms` object carrying `deliverables` + `quality_standards`. These defaults
 * describe exactly what Honeyglass always delivers, so filling in whatever a
 * request omits lets a bare price request yield the flat quote while a real
 * hire keeps every buyer-supplied value (e.g. the token address in the task).
 */
export const SERVICE_DEFAULTS = {
  taskDescription: 'Honeyglass read-only BEP-20 token safety screen',
  deliverables:
    'A JSON PASS / CAUTION / FAIL / UNKNOWN verdict with per-signal evidence and named sources.',
  qualityStandards:
    'Automated, read-only pre-trade screen via GoPlus + honeypot.is. No transaction is executed and no funds move. Not financial advice.',
} as const;

/**
 * Overlay Honeyglass's service defaults onto a negotiation request, filling
 * only the fields the caller omitted. Returns a new object; never mutates the
 * input. A string field counts as "provided" only when it is a non-empty
 * string, so a blank task_description still falls back to the default rather
 * than binding an empty on-chain description.
 */
export function withServiceDefaults(requestData: Record<string, unknown>): Record<string, unknown> {
  const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

  const task = nonEmpty(requestData.task_description)
    ? requestData.task_description
    : SERVICE_DEFAULTS.taskDescription;

  const incomingTerms =
    requestData.terms && typeof requestData.terms === 'object' && !Array.isArray(requestData.terms)
      ? (requestData.terms as Record<string, unknown>)
      : {};

  const terms: Record<string, unknown> = {
    ...incomingTerms,
    deliverables: nonEmpty(incomingTerms.deliverables)
      ? incomingTerms.deliverables
      : SERVICE_DEFAULTS.deliverables,
    quality_standards: nonEmpty(incomingTerms.quality_standards)
      ? incomingTerms.quality_standards
      : SERVICE_DEFAULTS.qualityStandards,
  };

  return { ...requestData, task_description: task, terms };
}

/**
 * Lazily-initialised ERC-8183 seller built on @bnbagent/sdk.
 *
 * All signing (EIP-191 quotes) and the on-chain commerce client come from the
 * SDK, so quotes are bound to the live chain-97 escrow and verify exactly the
 * way Pokter verifies them. The screening engine is untouched by this module.
 */
export class Seller {
  readonly address: `0x${string}`;
  private clientPromise?: Promise<ERC8183Client>;
  private handlerPromise?: Promise<NegotiationHandler>;

  constructor(private readonly config: CommerceConfig) {
    // Deterministic address from the key — no await, never logs the key.
    this.address = getAddress(privateKeyToAccount(config.sellerPrivateKey).address);
  }

  private wallet(): EVMWalletProvider {
    return new EVMWalletProvider({
      password: this.config.walletPassword,
      privateKey: this.config.sellerPrivateKey,
    });
  }

  /** The ERC-8183 commerce client (getJob / submit), connected to the escrow. */
  client(): Promise<ERC8183Client> {
    this.clientPromise ??= ERC8183Client.create({
      walletProvider: this.wallet(),
      network: this.config.network,
    }).catch((err) => {
      this.clientPromise = undefined;
      throw err;
    });
    return this.clientPromise;
  }

  private handler(): Promise<NegotiationHandler> {
    this.handlerPromise ??= this.client()
      .then((erc8183) =>
        NegotiationHandler.fromErc8183Client(erc8183, {
          servicePrice: this.config.servicePriceRaw,
          walletProvider: this.wallet(),
          quoteTtlSeconds: this.config.quoteTtlSeconds,
        }),
      )
      .catch((err) => {
        this.handlerPromise = undefined;
        throw err;
      });
    return this.handlerPromise;
  }

  /**
   * Produce a wallet-signed quote envelope for a negotiation request.
   * The returned object is the exact wire shape buyers anchor on-chain.
   */
  async negotiate(requestData: Record<string, unknown>): Promise<Record<string, unknown>> {
    const handler = await this.handler();
    const result = await handler.negotiate(withServiceDefaults(requestData));
    return result.toDict();
  }

  get category(): string {
    return this.config.category;
  }
}

let singleton: Seller | null | undefined;

/** Process-wide seller, or null when commerce is disabled. */
export function getSeller(config: CommerceConfig | null): Seller | null {
  if (config === null) return null;
  singleton ??= new Seller(config);
  return singleton;
}
