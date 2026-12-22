import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '../config/config.service';
import { PrismaService } from '../common/prisma/prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService,
    private prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get('jwtSecret'),
    });
  }

  /**
   * Whatever this returns becomes `req.user` — and therefore the `Actor` every
   * ownership filter is built from. Any field the scope rule needs must be
   * present here, or the filter silently degrades: a missing `role` would strip
   * a Super Admin down to a manager, and a missing `clientId` would leave a
   * client-portal login unable to see its own mandate.
   */
  async validate(payload: any) {
    const base = {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      // Null for staff logins; set for a client-portal VIEWER. Tokens issued
      // before this claim existed simply have no key, which reads as null and
      // scopes that (staff) session correctly.
      clientId: payload.clientId ?? null,
      // Set only on a token a Super Admin took to act as this user. Who they
      // are is kept so the session can be told apart and audited.
      impersonatorId: payload.imp ?? null,
      // Books the login is limited to, or null for every book. See
      // common/ownership-scope.ts, which narrows client queries by it.
      markets: Array.isArray(payload.mkts) && payload.mkts.length ? payload.mkts : null,
    };
    return { ...base, ...(await this.resolveScope(base)) };
  }

  /**
   * The bounded client sets, read fresh on every request rather than carried in
   * the token, so assigning or unassigning an RM, or moving a client between
   * households, takes effect on the next click instead of at the next refresh.
   * Only RM and client logins pay for the lookup; staff are scoped by ownerId
   * and Super Admins by nothing.
   */
  private async resolveScope(user: { id: string; role: string; clientId: string | null }) {
    if (user.role === 'RESEARCH_ANALYST') {
      const row = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: { principalId: true },
      });
      const principalId = row?.principalId ?? null;
      if (!principalId) return { principalId: null, scopeClientIds: [] as string[] };
      const clients = await this.prisma.client.findMany({
        where: { ownerId: principalId, assignedUserIds: { has: user.id } },
        select: { id: true },
      });
      return { principalId, scopeClientIds: clients.map((c) => c.id) };
    }
    if (user.role === 'VIEWER' && user.clientId) {
      const own = await this.prisma.client.findUnique({
        where: { id: user.clientId },
        select: { id: true, familyId: true },
      });
      if (!own) return { scopeClientIds: [] as string[] };
      if (!own.familyId) return { scopeClientIds: [own.id] };
      const members = await this.prisma.client.findMany({
        where: { familyId: own.familyId },
        select: { id: true },
      });
      // Own mandate first, so anything that reads "the" client of a login
      // (the Holdings default selection) still lands on the person's own book.
      return { scopeClientIds: [own.id, ...members.map((m) => m.id).filter((id) => id !== own.id)] };
    }
    return {};
  }
}
