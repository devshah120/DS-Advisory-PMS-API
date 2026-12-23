import { bookCurrencyOf } from '../common/trade-currency';
import { bookKey, livePriceInBook } from '../market/book-price';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../common/prisma/prisma.service';
import { MarketService } from '../market/market.service';
import { BOOK_LABEL, allowedBooks } from '../common/market-access';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';
import {
  buildFlows,
  isBulkImportClient,
  jun30Quantities,
  JUN30_REBASE_DATE,
  rebaseLedgerToJun30,
} from '../analytics/calculators/flows';
import { xirr } from '../analytics/calculators/xirr';
import {
  DEFAULT_MARKET,
  Market,
  benchmarksFor,
  currencyForMarket,
  marketForSymbol,
} from '../common/market-scope';
import {
  Actor,
  assertCanAccessClient,
  assertFirmWide,
  clientWhere,
  isFirmWide,
  clientOwnershipForCreate,
} from '../common/ownership-scope';
import { can } from '../common/auth/permissions';
import { AuditService } from '../audit/audit.service';

// Prisma persists SCREAMING_CASE enums; the HTTP contract uses lowercase.
const toDb = <T extends string>(v: T | undefined) =>
  v === undefined ? undefined : (v.toUpperCase() as any);

const toApi = (v: string | null | undefined) =>
  v == null ? v : (v.toLowerCase() as any);

// The User model splits names into first/last; a client only carries a single
// display name. Split on the first space so "Evergreen Capital" → ("Evergreen",
// "Capital") and a one-word name keeps an empty last name.
const firstNameOf = (name: string) => name.trim().split(/\s+/)[0] || name.trim();
const lastNameOf = (name: string) => {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? parts.slice(1).join(' ') : '';
};

function serialize<T extends { riskProfile: string; status: string; accountingMethod?: string }>(
  client: T
) {
  return {
    ...client,
    riskProfile: toApi(client.riskProfile),
    status: toApi(client.status),
    // CASH_FLOW -> cash_flow. toApi already lowercases; the underscore survives.
    accountingMethod: toApi(client.accountingMethod),
  };
}

/**
 * Portfolio value and XIRR for the Clients list, DERIVED — never read from the
 * stored Client.portfolioValue / Client.xirr columns.
 *
 * Those columns default to 0 and are only written by the workbook importer; the
 * bulk trade import writes holdings and a transaction ledger but never touches
 * them, so every bulk-imported client read $0.00 / 0.00% on the list. The
 * analytics engine already derives value the same way (quantity × price + cash);
 * this mirrors it so the list agrees with the Performance page.
 *
 *   portfolioValue = Σ(quantity × live price) + cashBalance   (cash is tracked but
 *                    idle — it inflates value, not the deployed-capital XIRR)
 *   xirr           = transactional XIRR over the BUY/SELL/DIVIDEND/FEES ledger,
 *                    terminal value = holdings only (idle cash excluded), or 0
 *                    when the ledger has no trades to solve on.
 *
 * Holdings are valued at LIVE quotes (with stored currentPrice as the fallback),
 * NOT the stored `marketValue` cache — because that is exactly how the Performance
 * page (SnapshotService) values them. Using the stored cache here made the list's
 * XIRR disagree with the Performance page (−38.9% vs −18.1% for Mrugesh) whenever
 * the cache had drifted from the live price. Same terminal value → same XIRR.
 */
/**
 * What `rebaseLedgerToJun30` needs to know about a client beyond its ledger:
 * today's quantities, and whether its 1-July BUYs are bulk-import artifacts.
 * Shared by `deriveMetrics` and the list's 30-June close fetch, so the closes
 * fetched are exactly the tickers the rebase will price.
 *
 * The stored baseline's date is loaded with the client, so
 * `isBulkImportClient` costs no extra query. It must be passed: judged by its
 * ledger alone, a house-baseline client disagreed with the Performance page
 * about the same 1-July rows.
 */
function rebaseInputs(client: {
  holdings: Array<{ ticker: string; quantity: number }>;
  baseline?: { baselineDate: Date } | null;
}) {
  return {
    currentQuantity: new Map(client.holdings.map((h) => [h.ticker, h.quantity])),
    bulkImport: isBulkImportClient({ baselineDate: client.baseline?.baselineDate }),
  };
}

function deriveMetrics(
  client: {
    cashBalance: number;
    holdings: Array<{ ticker: string; quantity: number; averageCost: number; currentPrice: number }>;
    transactions: Array<{ type: string; amount: number; date: Date; ticker: string | null; quantity: number | null }>;
    baseline?: { baselineDate: Date } | null;
  },
  /** In this client's book currency, as is `livePrice`. */
  jun30Close: Map<string, number>,
  /** ticker → live price; falls back to the holding's stored currentPrice when absent. */
  livePrice: Map<string, number>,
) {
  const holdingsValue = client.holdings.reduce(
    (s, h) => s + h.quantity * (livePrice.get(h.ticker) ?? h.currentPrice),
    0,
  );
  const portfolioValue = holdingsValue + client.cashBalance;

  // Every client is transactional now (see create/update). Terminal value is
  // holdings only — idle cash is excluded from the transactional return.
  //
  // The ledger is rebased onto a 30-June-2026 cost basis first — the SAME shared
  // transform the Performance page uses (rebaseLedgerToJun30 in flows.ts) — so the
  // list's XIRR matches the Performance page instead of showing the exploded
  // pre-rebase figure. Without this the two pages disagreed: Performance read
  // −16.9% while the list still showed +23,000,000%.
  //
  // Every client is rebased, including one whose ledger predates 30-June: the
  // house reports every book from the same 30-June base (see JUN30_REBASE_DATE).
  const { currentQuantity, bulkImport } = rebaseInputs(client);

  const rebased = rebaseLedgerToJun30(
    client.transactions,
    jun30Close,
    currentQuantity,
    bulkImport,
  );
  const built = buildFlows(rebased, 'TRANSACTIONAL', holdingsValue, new Date());
  let rate = 0;
  if (built.status === 'ok') {
    const solved = xirr(built.flows);
    if (solved.status === 'ok') rate = solved.rate * 100; // the list renders a percent
  }

  return { portfolioValue, xirr: rate };
}

@Injectable()
export class ClientsService {
  constructor(
    private prisma: PrismaService,
    private market: MarketService,
    private prices: HistoricalPriceService,
    private audit: AuditService,
  ) {}

  async create(dto: CreateClientDto, actor: Actor) {
    // Who this mandate will belong to. A manager always owns what they create;
    // only a Super Admin may name someone else (the form's "Assigned Manager").
    // An RM's new mandate belongs to their principal and is assigned to them.
    const ownership = clientOwnershipForCreate(actor, dto.ownerId);
    const ownerId = ownership.ownerId;
    await this.assertOwnerIsManager(ownerId);
    const assignedUserIds =
      dto.assignedUserIds !== undefined && can(actor.role, 'clients.assign')
        ? await this.validAssignees(ownerId, dto.assignedUserIds)
        : ownership.assignedUserIds;

    // Scoped: the broker+account uniqueness check must not report a conflict
    // against a mandate the caller cannot see. Doing so would leak that another
    // manager holds that account number — a slow enumeration of the firm's book
    // through the create form.
    const existing = await this.prisma.client.findFirst({
      where: {
        ...clientWhere(actor),
        broker: dto.broker,
        accountNumber: dto.accountNumber,
      },
      select: { id: true },
    });

    if (existing) {
      throw new ConflictException(
        `Account ${dto.accountNumber} already exists for broker ${dto.broker}`
      );
    }

    // The login account is a User row keyed by a unique email, so a client login
    // needs an email. Password is required on create (DTO), so require the email
    // alongside it rather than silently creating a client with no way to sign in.
    //
    // `ownerId` is pulled out and discarded here: the authoritative value was
    // already resolved through ownerForCreate above, and letting the raw payload
    // field survive into the spread would let a manager POST someone else's
    // ownerId and file a mandate into their book.
    const { password, ownerId: _ignoredOwnerId, assignedUserIds: _ignoredAssignees, ...clientData } = dto;
    if (!dto.email) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { email: 'An email is required to create the login account' },
      });
    }
    // The email must be free across all users (staff and other client logins).
    const emailTaken = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: { id: true },
    });
    if (emailTaken) {
      throw new ConflictException({
        message: 'Please correct the highlighted fields.',
        errors: { email: 'An account with this email already exists' },
      });
    }

    // Which book this mandate belongs to. The currency follows from it unless the
    // caller named one explicitly — an Indian client should report in rupees
    // without the form having to restate that on every create, and the schema's
    // "USD" column default would otherwise quietly win.
    const market: Market = (dto.market as Market) ?? DEFAULT_MARKET;

    // A household holds accounts from one book only — see FamiliesService.
    await this.assertFamilyExists(dto.familyId);
    // And the manager must be allowed that book (Portfolio Managers > Books).
    await this.assertOwnerRunsBook(ownerId, market);
    const benchmark = await this.benchmarkFor(dto.benchmark, market);

    try {
      const client = await this.prisma.client.create({
        data: {
          ...clientData,
          benchmark: benchmark.code,
          benchmarkId: benchmark.id,
          ownerId,
          assignedUserIds,
          market,
          currency: dto.currency ?? currencyForMarket(market),
          riskProfile: toDb(dto.riskProfile),
          status: toDb(dto.status),
          // Every client is transactional now — the cash-flow method has been
          // retired from the product. Force it regardless of what the payload
          // carries so an old client or a stale form can't reintroduce it.
          accountingMethod: 'TRANSACTIONAL',
          inceptionDate: new Date(dto.inceptionDate),
          // Create the client's own login (role VIEWER) in the same write, linked
          // by clientId. Reuses the existing /auth/login + JWT + reset flow.
          loginUsers: {
            create: {
              email: dto.email,
              firstName: firstNameOf(dto.name),
              lastName: lastNameOf(dto.name),
              password: await bcrypt.hash(password, 10),
              role: 'VIEWER',
            },
          },
        },
      });
      return serialize(client);
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('A client with these details already exists');
      }
      throw err;
    }
  }

  /**
   * Rejects an "Assigned Manager" that cannot actually hold a book.
   *
   * A mandate assigned to a client-portal login (VIEWER) would be invisible to
   * every manager and to the portal user alike; one assigned to a deactivated
   * account would be invisible to everyone but a Super Admin. Both are silent
   * data-loss shapes, so they are rejected at the point of assignment rather
   * than discovered later as a client that "disappeared".
   *
   * Null is valid and means UNASSIGNED — Super-Admin-visible only.
   */
  /**
   * A login limited to some books (User.markets) cannot be given a mandate in
   * another: it would vanish from their lists the moment it was assigned.
   */
  private async assertOwnerRunsBook(ownerId: string | null, market: Market) {
    if (!ownerId) return;
    const owner = await this.prisma.user.findUnique({ where: { id: ownerId }, select: { markets: true } });
    const books = allowedBooks(owner?.markets);
    if (!books.includes(market)) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: {
          ownerId: `That manager runs only the ${books.map((b) => BOOK_LABEL[b]).join(' and ')} book`,
        },
      });
    }
  }

  private async assertOwnerIsManager(ownerId: string | null) {
    if (!ownerId) return;

    const owner = await this.prisma.user.findUnique({
      where: { id: ownerId },
      select: { id: true, role: true, active: true, clientId: true },
    });

    // An RM / Analyst works a principal's book; they never own one.
    if (!owner || owner.clientId || owner.role === 'VIEWER' || owner.role === 'RESEARCH_ANALYST') {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { ownerId: 'Select a staff member who can hold a book of business' },
      });
    }
    if (!owner.active) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { ownerId: 'That account is deactivated' },
      });
    }
  }

  /**
   * The assignee list, validated: every id must be an active RM / Analyst
   * whose principal is the client's owner. An unassigned client (no owner)
   * can have no RMs, since an RM only ever sees their principal's clients.
   */
  private async validAssignees(ownerId: string | null, ids: string[]): Promise<string[]> {
    const wanted = [...new Set(ids.filter(Boolean))];
    if (!wanted.length) return [];
    if (!ownerId) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { assignedUserIds: 'Assign the client to an Advisor before assigning RMs' },
      });
    }
    const rms = await this.prisma.user.findMany({
      where: { id: { in: wanted }, role: 'RESEARCH_ANALYST', principalId: ownerId, active: true },
      select: { id: true },
    });
    if (rms.length !== wanted.length) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { assignedUserIds: "Every assigned RM must be an active RM on this Advisor's team" },
      });
    }
    return wanted;
  }

  /**
   * Rejects placing a mandate in a household from another book.
   *
   * The family view sums its members' positions into one portfolio value, and
   * an INR mandate cannot be added to a USD household without an FX rate the
   * codebase does not have. Catching it here (as well as in FamiliesService)
   * means neither entry point — the client form or the family editor — can
   * create the mismatch.
   */
  /**
   * The Benchmark row a client's chosen code points at, as the `benchmarkId`
   * every performance engine joins on.
   *
   * The form has always saved only the `benchmark` code, and nothing turned it
   * into a `benchmarkId` — so once `repair:client-benchmarks` had stamped an id
   * on a client, choosing a different index in the form changed the label and
   * nothing else. Resolving it on every save is what makes the dropdown real.
   *
   * A code from the other book is refused rather than stored: a USD mandate
   * measured against the Nifty is the cross-market mismatch
   * resolveBenchmark's market scoping exists to prevent.
   */
  private async benchmarkFor(code: string, market: Market): Promise<{ id: string; code: string }> {
    const row = await this.prisma.benchmark.findUnique({
      where: { code },
      select: { id: true, code: true, name: true, market: true },
    });
    if (!row) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: {
          benchmark: benchmarksFor(market).some((b) => b.code === code)
            ? `"${code}" hasn't been set up on the server yet — run npm run seed:market-benchmarks`
            : `"${code}" is not a recognised benchmark`,
        },
      });
    }
    if (row.market !== market) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { benchmark: `${row.name} is a ${row.market} benchmark — this mandate is in the ${market} book` },
      });
    }
    return { id: row.id, code: row.code };
  }

  /**
   * The household must exist. It may be in either book: a household can hold
   * an NRI's US and Indian accounts together, for the Global Consolidated view.
   * Single-book views count only its home-book members (common/family-book.ts),
   * so joining a household in the other book changes no figure in this one.
   */
  private async assertFamilyExists(familyId: string | null | undefined) {
    if (!familyId) return;

    const family = await this.prisma.family.findUnique({
      where: { id: familyId },
      select: { id: true },
    });
    if (!family) {
      throw new BadRequestException({
        message: 'Please correct the highlighted fields.',
        errors: { familyId: 'That family no longer exists' },
      });
    }
  }

  /**
   * `market` narrows the list to one book. Optional — an omitted value returns
   * every book, which is what a firm-wide export or an admin screen wants; the
   * header's country selector always sends it.
   *
   * `actor` narrows it to one MANAGER, and unlike market it is REQUIRED — note
   * it sits before the optional `market` in the signature for that reason.
   * Omitting the book is a display choice; omitting the owner would be a data
   * leak, so the compiler is made to enforce it rather than a reviewer. A Super
   * Admin's filter resolves to `{}` and sees the firm.
   */
  async findAll(actor: Actor, skip = 0, take = 10, market?: Market) {
    const where = {
      ...clientWhere(actor),
      ...(market ? { market } : {}),
    };
    const [clients, total] = await Promise.all([
      this.prisma.client.findMany({
        where,
        skip,
        take,
        orderBy: { createdAt: 'desc' },
        include: {
          holdings: true,
          transactions: true,
          // The list shows which household a mandate belongs to, and the
          // family selector is built from the same read.
          family: { select: { id: true, name: true } },
          // Decides whether the 1-July rows are import artifacts (rebaseInputs).
          baseline: { select: { baselineDate: true } },
        },
      }),
      this.prisma.client.count({ where }),
    ]);

    // Distinct tickers held across this page, resolved once per book and shared
    // by every client's deriveMetrics.
    const books = [...new Set(clients.map(bookCurrencyOf))];

    // 30-June-2026 closes (the rebasing cost basis) and today's LIVE quotes (the
    // terminal value) — both keyed by ledger ticker. Live quotes make the list's
    // terminal value identical to the Performance page's, so the XIRRs agree;
    // MarketService caches per ticker for an hour, so a symbol held by several
    // clients hits Yahoo at most once.
    //
    // The closes are for every ticker any client on the page HELD on 30-June
    // (which may since have been sold), and they are the session's actual
    // close from the same resolver the Performance page uses — never the
    // split-adjusted `PriceBar.adjClose`, which undervalues a 30-June share
    // count for anything that has split or issued a bonus since.
    const jun30Close = new Map<string, Map<string, number>>();
    for (const book of books) {
      const jun30Tickers = new Set(
        clients
          .filter((c) => bookCurrencyOf(c) === book)
          .flatMap((c) => {
            const { currentQuantity, bulkImport } = rebaseInputs(c);
            return [...jun30Quantities(c.transactions, currentQuantity, bulkImport).keys()];
          }),
      );
      jun30Close.set(book, await this.prices.closesOn([...jun30Tickers], JUN30_REBASE_DATE, book));
    }

    // Stored tickers are already fully qualified ('RELIANCE.NS'), so the market
    // is read off the symbol itself rather than the client's — a lookup here
    // needs no hint and stays correct even for a mixed page of both books.
    const livePrice = new Map(books.map((book) => [book, new Map<string, number>()]));
    const held = new Map(
      clients.flatMap((c) =>
        c.holdings.map((h) => [bookKey(h.ticker, bookCurrencyOf(c)), { ticker: h.ticker, book: bookCurrencyOf(c) }] as const),
      ),
    );
    await Promise.all(
      [...held.values()].map(async ({ ticker, book }) => {
        try {
          const price = await livePriceInBook(this.market, ticker, book, marketForSymbol(ticker));
          if (price !== undefined) livePrice.get(book)!.set(ticker, price);
        } catch {
          // Absent → deriveMetrics falls back to the holding's stored currentPrice.
        }
      }),
    );

    return {
      // Overlay the derived portfolioValue / xirr onto the serialized record so
      // the list stops showing $0.00 / 0.00% for bulk-imported clients whose
      // stored columns were never written. cashBalance stays as stored.
      // `baseline` was loaded only to classify the 1-July rows; it is not part
      // of the list's response shape.
      data: clients.map(({ baseline, ...c }) => ({
        ...serialize(c),
        ...deriveMetrics({ ...c, baseline }, jun30Close.get(bookCurrencyOf(c))!, livePrice.get(bookCurrencyOf(c))!),
      })),
      total,
      page: Math.floor(skip / take) + 1,
      limit: take,
      totalPages: Math.ceil(total / take),
    };
  }

  /**
   * One mandate, if this actor is allowed to see it.
   *
   * The ownership check runs AFTER the fetch rather than as a `where` clause so
   * that "absent" and "not yours" both land in assertCanAccessClient and come
   * back as the same NotFoundException — a 403 here would confirm the id exists
   * and turn id-guessing into a census of the firm's clients.
   */
  async findOne(id: string, actor: Actor) {
    const client = await this.prisma.client.findUnique({
      where: { id },
      include: {
        holdings: true,
        transactions: true,
        research: true,
        family: { select: { id: true, name: true } },
      },
    });

    assertCanAccessClient(actor, client);
    return serialize(client!);
  }

  async update(id: string, dto: UpdateClientDto, actor: Actor) {
    // Doubles as the ownership gate: findOne throws NotFound unless this actor
    // owns the mandate, so everything below is already authorised.
    const current = await this.findOne(id, actor);

    // Reassigning a mandate to another manager is a Super-Admin-only act. A
    // manager who could set this could push a client out of their own book (or,
    // worse, pull one in) and quietly move the data this whole boundary exists
    // to separate.
    const ownerChanges = dto.ownerId !== undefined && dto.ownerId !== current.ownerId;
    if (ownerChanges) {
      assertFirmWide(actor, 'reassign a client to another manager');
      await this.assertOwnerIsManager(dto.ownerId ?? null);
      await this.assertOwnerRunsBook(dto.ownerId ?? null, current.market as Market);
    }
    const nextOwner = ownerChanges ? dto.ownerId ?? null : current.ownerId ?? null;

    // Who works this client. Only an Advisor or Super Admin may change it; an
    // RM resaving the form sends the list back unchanged, which is allowed.
    let nextAssignees: string[] | undefined;
    const currentAssignees: string[] = (current as { assignedUserIds?: string[] }).assignedUserIds ?? [];
    if (dto.assignedUserIds !== undefined) {
      const same =
        dto.assignedUserIds.length === currentAssignees.length &&
        dto.assignedUserIds.every((id) => currentAssignees.includes(id));
      if (!same) {
        if (!can(actor.role, 'clients.assign')) {
          throw new ForbiddenException('Only an Advisor / Principal can assign RMs to a client.');
        }
        nextAssignees = await this.validAssignees(nextOwner, dto.assignedUserIds);
      }
    }
    // A client moving to another Advisor keeps none of the old team: an RM
    // only ever works their own principal's clients.
    if (ownerChanges && nextAssignees === undefined && currentAssignees.length) {
      nextAssignees = [];
    }

    // Validated against the mandate's own book (which an edit cannot change),
    // not the payload's — otherwise an omitted `market` would fall back to the
    // US default and let an Indian client join a US household.
    if (dto.familyId !== undefined) {
      await this.assertFamilyExists(dto.familyId);
    }
    // Same book rule as the family check: validated against the mandate's own
    // market. Omitted from the payload, the stored benchmark is left alone.
    const benchmark =
      dto.benchmark !== undefined
        ? await this.benchmarkFor(dto.benchmark, current.market as Market)
        : null;

    // Password is edit-optional: a blank/absent value leaves the login unchanged.
    // Never persist it on the client row — hash it into the linked User instead.
    //
    // `ownerId` is split out and re-applied below only when the actor passed the
    // Super-Admin check above; letting the spread carry it would reintroduce the
    // reassignment path that check exists to close.
    const { password, ownerId: requestedOwnerId, assignedUserIds: _assignees, ...clientData } = dto;
    if (password) {
      const login = await this.prisma.user.findFirst({
        where: { clientId: id },
        select: { id: true },
      });
      const hashed = await bcrypt.hash(password, 10);
      if (login) {
        await this.prisma.user.update({
          where: { id: login.id },
          data: { password: hashed },
        });
      } else {
        // The client predates client logins (or never had one). Create it now —
        // this needs an email, which comes from the payload or the stored record.
        const email = dto.email ?? current.email;
        if (!email) {
          throw new BadRequestException({
            message: 'Please correct the highlighted fields.',
            errors: { email: 'An email is required to create the login account' },
          });
        }
        const emailTaken = await this.prisma.user.findUnique({
          where: { email },
          select: { id: true },
        });
        if (emailTaken) {
          throw new ConflictException({
            message: 'Please correct the highlighted fields.',
            errors: { email: 'An account with this email already exists' },
          });
        }
        const name = dto.name ?? current.name;
        await this.prisma.user.create({
          data: {
            email,
            firstName: firstNameOf(name),
            lastName: lastNameOf(name),
            password: hashed,
            role: 'VIEWER',
            clientId: id,
          },
        });
      }
    }

    // Keep the login's email in sync when the client's contact email changes.
    if (dto.email) {
      await this.prisma.user.updateMany({
        where: { clientId: id },
        data: { email: dto.email },
      });
    }

    const client = await this.prisma.client.update({
      where: { id },
      data: {
        ...clientData,
        ...(benchmark ? { benchmark: benchmark.code, benchmarkId: benchmark.id } : {}),
        // Only a Super Admin reaches here with a changed value — the guard at
        // the top of this method already threw for anyone else.
        ...(isFirmWide(actor) && requestedOwnerId !== undefined
          ? { ownerId: requestedOwnerId }
          : {}),
        ...(nextAssignees !== undefined ? { assignedUserIds: { set: nextAssignees } } : {}),
        riskProfile: toDb(dto.riskProfile),
        status: toDb(dto.status),
        // Retired: always transactional. Saving any client normalizes a
        // legacy CASH_FLOW record onto the surviving method.
        accountingMethod: 'TRANSACTIONAL',
        inceptionDate: dto.inceptionDate ? new Date(dto.inceptionDate) : undefined,
      },
    });
    return serialize(client);
  }

  async remove(id: string, actor: Actor) {
    // Ownership gate — NotFound for a mandate that is not this actor's, so a
    // manager cannot delete (or probe for) another manager's client.
    //
    // Only an Advisor or Super Admin gets here (clients.delete on the route).
    // The delete is a hard cascade with no backup, so the audit line keeps a
    // summary of what went: enough to know what to rebuild from broker data.
    const client = await this.findOne(id, actor);
    await this.prisma.client.delete({ where: { id } });
    await this.audit.record({
      actor,
      action: 'CLIENT_DELETE',
      entityType: 'Client',
      entityId: id,
      entityLabel: client.name,
      clientId: id,
      summary: `Deleted client ${client.name} with ${client.holdings.length} holdings and ${client.transactions.length} transactions`,
      before: {
        name: client.name,
        broker: client.broker,
        accountNumber: client.accountNumber,
        market: client.market,
        ownerId: client.ownerId,
        familyId: client.familyId,
        holdings: client.holdings.map((h: any) => ({ ticker: h.ticker, quantity: h.quantity, averageCost: h.averageCost })),
        transactionCount: client.transactions.length,
      },
    });
    return { success: true, id };
  }

  /** Headline count for the caller's own book; the firm's, for a Super Admin. */
  async count(actor: Actor) {
    return this.prisma.client.count({ where: clientWhere(actor) });
  }

  async getClientMetrics(id: string, actor: Actor) {
    const client = await this.findOne(id, actor);

    const totalValue = client.holdings.reduce(
      (sum: number, h: any) => sum + h.marketValue,
      0
    );
    const totalCost = client.holdings.reduce(
      (sum: number, h: any) => sum + h.averageCost * h.quantity,
      0
    );

    return {
      ...client,
      totalInvested: totalCost,
      unrealizedGain: totalValue - totalCost,
      gainPercent: totalCost ? ((totalValue - totalCost) / totalCost) * 100 : 0,
    };
  }
}
