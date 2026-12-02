import type { Context, Hono } from 'hono';
import type { Pool } from 'pg';
import type { AppDeps, AppEnv } from '../app-deps.ts';
import { isValidAddress, normalizeAddress, recoverEip191Address } from '../auth/eip191.ts';
import { mountPvpAuth } from '../auth/pvp-session.ts';
import { withTx } from '../db/tx.ts';
import { bytesToHex, hexToBytes, keccak256Hex } from '../game/keccak.ts';
import {
  computeActionStructHash,
  formatRevealMessage,
  playPvp,
  PVP_TIER_UNITS,
  toPvpPublicState,
  type PvpActionKind,
  type PvpPublicState,
  type PvpSeat,
} from '../game/pvp.ts';
import { HttpError } from '../http/errors.ts';
import {
  countQueuedAhead,
  findActiveQueueMatch,
  findDirectTicketById,
  findMatch,
  findOpenQueueTicket,
  findTicket,
  getRevealPresence,
  getTierQueuedCounts,
  getWalletMatchStats,
  insertAction,
  insertReveal,
  listActiveDirectMatches,
  listIncomingDirectTickets,
  listMatchActions,
  listMatchReveals,
  listOutgoingDirectTickets,
  listWalletFinishedMatches,
  lockMatch,
  updateMatchProgress,
  type PvpMatchRecord,
  type PvpScopeFilter,
  type PvpTicketRecord,
} from '../repos/pvp.ts';

const UINT_RE = /^(0|[1-9][0-9]*)$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const SIG65_RE = /^0x[0-9a-fA-F]{130}$/;

export function mountPvp(app: Hono<AppEnv>, deps: AppDeps): void {
  mountPvpAuth(app, deps);

  app.get('/api/pvp/queue', async (c) => {
    const wallet = c.get('pvpWallet');
    const scope = parseScopeFilter(c);
    const [counts, openTicket, activeMatch] = await Promise.all([
      getTierQueuedCounts(deps.pvp, scope),
      findOpenQueueTicket(deps.pvp, wallet, scope),
      findActiveQueueMatch(deps.pvp, wallet, scope),
    ]);

    const ahead = openTicket
      ? await countQueuedAhead(deps.pvp, {
          chainId: openTicket.chainId,
          contract: openTicket.contract,
          tierUnits: openTicket.tierUnits,
          queueIndex: openTicket.queueIndex,
        })
      : 0;

    return c.json({
      wallet,
      tiers: PVP_TIER_UNITS.map((tierUnits) => ({
        tierUnits,
        queuedCount: counts.get(tierUnits) ?? 0,
        place: openTicket && openTicket.tierUnits === tierUnits ? ahead : null,
      })),
      openTicket: openTicket ? toQueueTicketView(openTicket) : null,
      activeMatch: activeMatch ? toMatchSummary(activeMatch) : null,
    });
  });

  app.get('/api/pvp/direct', async (c) => {
    const wallet = c.get('pvpWallet');
    const scope = parseScopeFilter(c);
    const [incoming, outgoing, activeMatches] = await Promise.all([
      listIncomingDirectTickets(deps.pvp, wallet, scope),
      listOutgoingDirectTickets(deps.pvp, wallet, scope),
      listActiveDirectMatches(deps.pvp, wallet, scope),
    ]);

    return c.json({
      wallet,
      incoming: incoming.map(toDirectTicketView),
      outgoing: outgoing.map(toDirectTicketView),
      activeMatches: activeMatches.map(toMatchSummary),
    });
  });

  app.get('/api/pvp/history', async (c) => {
    const wallet = c.get('pvpWallet');
    const scope = parseScopeFilter(c);
    const rawLimit = c.req.query('limit');
    let limit = 20;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw new HttpError(400, 'limit must be an integer between 1 and 50');
      }
      limit = parsed;
    }

    const [stats, finished] = await Promise.all([
      getWalletMatchStats(deps.pvp, wallet, scope),
      listWalletFinishedMatches(deps.pvp, wallet, scope, limit),
    ]);

    return c.json({
      wallet,
      stats,
      matches: finished.map((m) => toHistoryItem(wallet, m)),
    });
  });

  app.get('/api/pvp/direct/:ticketId', async (c) => {
    const wallet = c.get('pvpWallet');
    const ticketId = parseUintParam(c.req.param('ticketId'), 'ticketId');
    const scope = parseScopeFilter(c);

    const ticket = await findDirectTicketById(deps.pvp, ticketId, scope);
    if (!ticket) throw new HttpError(404, 'Direct ticket not found');
    if (wallet !== ticket.wallet && wallet !== ticket.invitedWallet) {
      throw new HttpError(403, 'Not authorized for this direct ticket');
    }

    return c.json(toDirectTicketView(ticket));
  });

  app.get('/api/pvp/match/:id', async (c) => {
    const wallet = c.get('pvpWallet');
    const matchId = parseUintParam(c.req.param('id'), 'matchId');
    const scope = parseScopeFilter(c);

    const match = await findMatch(deps.pvp, matchId, scope);
    if (!match) throw new HttpError(404, 'Match not found');
    if (wallet !== match.walletNewer && wallet !== match.walletOlder) {
      throw new HttpError(403, 'You are not seated in this match');
    }

    return c.json(await buildMatchView(deps.pvp, wallet, match));
  });

  app.post('/api/pvp/match/:id/reveal', async (c) => {
    const wallet = c.get('pvpWallet');
    const matchId = parseUintParam(c.req.param('id'), 'matchId');
    const scope = parseScopeFilter(c);
    const body = await readJsonObject(c);

    const rawSignature = body.signature;
    if (typeof rawSignature !== 'string' || !SIG65_RE.test(rawSignature)) {
      throw new HttpError(400, 'signature must be a 65-byte 0x-hex string');
    }
    const normalizedSig = bytesToHex(hexToBytes(rawSignature, 65));

    let requestedTicketId: number | undefined;
    if (body.ticketId !== undefined && body.ticketId !== null) {
      if (typeof body.ticketId === 'number') {
        if (!Number.isSafeInteger(body.ticketId) || body.ticketId < 0) {
          throw new HttpError(400, 'Invalid ticketId');
        }
        requestedTicketId = body.ticketId;
      } else if (typeof body.ticketId === 'string') {
        if (!UINT_RE.test(body.ticketId)) {
          throw new HttpError(400, 'Invalid ticketId');
        }
        const parsed = Number(body.ticketId);
        if (!Number.isSafeInteger(parsed)) {
          throw new HttpError(400, 'Invalid ticketId');
        }
        requestedTicketId = parsed;
      } else {
        throw new HttpError(400, 'Invalid ticketId');
      }
    }

    const committedScope = await withTx(deps.pvp, async (client) => {
      const match = await lockMatch(client, matchId, scope);
      if (!match) throw new HttpError(404, 'Match not found');
      if (wallet !== match.walletNewer && wallet !== match.walletOlder) {
        throw new HttpError(403, 'You are not seated in this match');
      }
      if (match.status !== 'reveal') {
        throw new HttpError(409, 'Match is not in reveal phase');
      }
      if (
        requestedTicketId !== undefined &&
        requestedTicketId !== match.ticketNewer &&
        requestedTicketId !== match.ticketOlder
      ) {
        throw new HttpError(400, 'ticketId does not belong to this match');
      }

      const computedCommit = keccak256Hex(hexToBytes(normalizedSig, 65));
      const isSelfPlay = match.walletNewer === match.walletOlder;
      let ticket: PvpTicketRecord;

      if (isSelfPlay) {
        const existingReveals = await listMatchReveals(
          client,
          match.chainId,
          match.contract,
          match.ticketNewer,
          match.ticketOlder,
        );
        const candidateIds =
          requestedTicketId !== undefined
            ? [requestedTicketId]
            : [match.ticketNewer, match.ticketOlder];
        const unrevealedIds = candidateIds.filter((id) => !existingReveals.has(id));
        if (unrevealedIds.length === 0) {
          throw new HttpError(409, 'Ticket already revealed');
        }

        const candidateTickets: PvpTicketRecord[] = [];
        for (const id of unrevealedIds) {
          const found = await findTicket(client, match.chainId, match.contract, id);
          if (!found) throw new HttpError(404, 'Ticket not found');
          if (found.wallet !== wallet) {
            throw new HttpError(403, 'Ticket wallet mismatch');
          }
          candidateTickets.push(found);
        }

        const matched = candidateTickets.find((t) => t.commitHash === computedCommit);
        if (!matched) {
          if (requestedTicketId === undefined) {
            const revealedIds = candidateIds.filter((id) => existingReveals.has(id));
            for (const id of revealedIds) {
              const revealedTicket = await findTicket(client, match.chainId, match.contract, id);
              if (revealedTicket && revealedTicket.commitHash === computedCommit) {
                throw new HttpError(409, 'Ticket already revealed');
              }
            }
          }
          throw new HttpError(400, 'Reveal signature does not match ticket commit');
        }
        ticket = matched;
      } else {
        const mySeat: PvpSeat = wallet === match.walletNewer ? 0 : 1;
        const myTicketId = mySeat === 0 ? match.ticketNewer : match.ticketOlder;
        if (requestedTicketId !== undefined && requestedTicketId !== myTicketId) {
          throw new HttpError(403, 'Ticket wallet mismatch');
        }
        const found = await findTicket(client, match.chainId, match.contract, myTicketId);
        if (!found) throw new HttpError(404, 'Ticket not found');
        if (found.wallet !== wallet) {
          throw new HttpError(403, 'Ticket wallet mismatch');
        }
        if (computedCommit !== found.commitHash) {
          throw new HttpError(400, 'Reveal signature does not match ticket commit');
        }
        ticket = found;
      }

      const seedMessage = formatRevealMessage(match.chainId, match.contract, ticket.id);
      let recovered: string;
      try {
        recovered = recoverEip191Address(seedMessage, normalizedSig, { strictEvmV: true });
      } catch {
        throw new HttpError(400, 'Invalid reveal signature');
      }
      if (recovered !== wallet) {
        throw new HttpError(400, 'Invalid reveal signature');
      }

      await insertReveal(client, match.chainId, match.contract, ticket.id, normalizedSig);

      const revealsMap = await listMatchReveals(
        client,
        match.chainId,
        match.contract,
        match.ticketNewer,
        match.ticketOlder,
      );
      const sigNewer = revealsMap.get(match.ticketNewer);
      const sigOlder = revealsMap.get(match.ticketOlder);

      if (sigNewer && sigOlder) {
        const play = playPvp({
          matchId: String(match.id),
          sigNewer,
          sigOlder,
          actions: [],
        });
        const publicState = toPvpPublicState(play);
        await updateMatchProgress(client, {
          chainId: match.chainId,
          contract: match.contract,
          matchId: match.id,
          status: play.done ? 'ready' : 'acting',
          seatToAct: play.done ? null : play.seatToAct,
          stateJson: publicState,
          result: play.done ? play.result : null,
        });
      }

      return { chainId: match.chainId, contract: match.contract };
    });

    const updated = await findMatch(deps.pvp, matchId, committedScope);
    if (!updated) throw new HttpError(404, 'Match not found');
    return c.json(await buildMatchView(deps.pvp, wallet, updated));
  });

  app.post('/api/pvp/match/:id/action', async (c) => {
    const wallet = c.get('pvpWallet');
    const matchId = parseUintParam(c.req.param('id'), 'matchId');
    const scope = parseScopeFilter(c);
    const body = await readJsonObject(c);

    const nonce = body.nonce;
    const kind = body.kind;
    const rawVisibleCommit = body.visibleCommit;
    const rawSignature = body.signature;

    if (typeof nonce !== 'number' || !Number.isInteger(nonce) || nonce < 0 || nonce > 0xffffffff) {
      throw new HttpError(400, 'nonce must be a uint32 integer');
    }
    if (kind !== 'hit' && kind !== 'stand') {
      throw new HttpError(400, "kind must be 'hit' or 'stand'");
    }
    if (typeof rawVisibleCommit !== 'string' || !BYTES32_RE.test(rawVisibleCommit)) {
      throw new HttpError(400, 'visibleCommit must be a 32-byte 0x-hex string');
    }
    if (typeof rawSignature !== 'string' || !SIG65_RE.test(rawSignature)) {
      throw new HttpError(400, 'signature must be a 65-byte 0x-hex string');
    }

    const visibleCommit = rawVisibleCommit.toLowerCase();
    const normalizedSig = bytesToHex(hexToBytes(rawSignature, 65));

    const committedScope = await withTx(deps.pvp, async (client) => {
      const match = await lockMatch(client, matchId, scope);
      if (!match) throw new HttpError(404, 'Match not found');
      if (wallet !== match.walletNewer && wallet !== match.walletOlder) {
        throw new HttpError(403, 'You are not seated in this match');
      }
      if (match.status !== 'acting') {
        throw new HttpError(409, 'Match is not in acting phase');
      }
      if (!match.withinRefundWindow) {
        throw new HttpError(409, 'Match refund window has elapsed');
      }
      if (match.seatToAct === null) {
        throw new HttpError(409, 'Match has no active seat');
      }

      const callerSeat: PvpSeat =
        match.walletNewer === match.walletOlder
          ? match.seatToAct
          : wallet === match.walletNewer
            ? 0
            : 1;

      if (callerSeat !== match.seatToAct) {
        throw new HttpError(400, "Not this seat's turn");
      }

      const revealsMap = await listMatchReveals(
        client,
        match.chainId,
        match.contract,
        match.ticketNewer,
        match.ticketOlder,
      );
      const sigNewer = revealsMap.get(match.ticketNewer);
      const sigOlder = revealsMap.get(match.ticketOlder);
      if (!sigNewer || !sigOlder) {
        throw new HttpError(409, 'Match reveals are incomplete');
      }

      const existingActions = await listMatchActions(client, match.chainId, match.contract, match.id);
      if (nonce !== existingActions.length) {
        throw new HttpError(400, 'Invalid action nonce');
      }

      const priorActions: { seat: PvpSeat; kind: PvpActionKind }[] = existingActions.map((a) => ({
        seat: a.seat,
        kind: a.kind,
      }));
      const currentPlay = playPvp({
        matchId: String(match.id),
        sigNewer,
        sigOlder,
        actions: priorActions,
      });
      if (visibleCommit !== currentPlay.currentVisibleCardsHash.toLowerCase()) {
        throw new HttpError(400, 'Visible cards commit mismatch');
      }

      const structHash = computeActionStructHash({
        chainId: match.chainId,
        escrowAddress: match.contract,
        matchId: String(match.id),
        nonce,
        seat: callerSeat,
        kind,
        visibleCardsHash: visibleCommit,
      });

      let recovered: string;
      try {
        recovered = recoverEip191Address(hexToBytes(structHash, 32), normalizedSig, { strictEvmV: true });
      } catch {
        throw new HttpError(400, 'Invalid action signature');
      }
      if (recovered !== wallet) {
        throw new HttpError(400, 'Invalid action signature');
      }

      // Validate the next move with playPvp before persisting any DB row.
      const nextPlay = playPvp({
        matchId: String(match.id),
        sigNewer,
        sigOlder,
        actions: [...priorActions, { seat: callerSeat, kind }],
      });

      await insertAction(client, {
        chainId: match.chainId,
        contract: match.contract,
        matchId: match.id,
        nonce,
        wallet,
        seat: callerSeat,
        kind,
        visibleCommit,
        signature: normalizedSig,
      });

      const nextPublicState = toPvpPublicState(nextPlay);
      await updateMatchProgress(client, {
        chainId: match.chainId,
        contract: match.contract,
        matchId: match.id,
        status: nextPlay.done ? 'ready' : 'acting',
        seatToAct: nextPlay.done ? null : nextPlay.seatToAct,
        stateJson: nextPublicState,
        result: nextPlay.done ? nextPlay.result : null,
      });

      return { chainId: match.chainId, contract: match.contract };
    });

    const updated = await findMatch(deps.pvp, matchId, committedScope);
    if (!updated) throw new HttpError(404, 'Match not found');
    return c.json(await buildMatchView(deps.pvp, wallet, updated));
  });
}

async function buildMatchView(pool: Pool, wallet: string, match: PvpMatchRecord) {
  const mySeat: PvpSeat =
    match.walletNewer === match.walletOlder
      ? (match.seatToAct ?? 0)
      : wallet === match.walletNewer
        ? 0
        : 1;
  const base = {
    matchId: match.id,
    chainId: match.chainId,
    contract: match.contract,
    mode: match.mode,
    tierUnits: match.tierUnits,
    status: match.status,
    mySeat,
    seatToAct: match.seatToAct,
    walletNewer: match.walletNewer,
    walletOlder: match.walletOlder,
    ticketNewer: match.ticketNewer,
    ticketOlder: match.ticketOlder,
    refundAfter: match.refundAfter.toISOString(),
    withinRefundWindow: match.withinRefundWindow,
    result: match.result,
    feeUnits: match.feeUnits,
    payoutNewer: match.payoutNewer,
    payoutOlder: match.payoutOlder,
    settleTx: match.settleTx,
    createdAt: match.createdAt.toISOString(),
  };

  if (match.status === 'reveal' || match.status === 'acting') {
    const presence = await getRevealPresence(
      pool,
      match.chainId,
      match.contract,
      match.ticketNewer,
      match.ticketOlder,
    );
    const state: PvpPublicState | null =
      match.status === 'acting' && match.stateJson
        ? {
            ...match.stateJson,
            done: false,
            dealerCards: [match.stateJson.dealerUp],
            dealerTotal: null,
            dealerSoft: false,
            dealerNatural: null,
            result: null,
          }
        : null;

    return {
      ...base,
      newerRevealed: presence.has(match.ticketNewer),
      olderRevealed: presence.has(match.ticketOlder),
      state,
    };
  }

  const [revealsMap, actions] = await Promise.all([
    listMatchReveals(pool, match.chainId, match.contract, match.ticketNewer, match.ticketOlder),
    listMatchActions(pool, match.chainId, match.contract, match.id),
  ]);

  const sigNewer = revealsMap.get(match.ticketNewer) ?? null;
  const sigOlder = revealsMap.get(match.ticketOlder) ?? null;

  return {
    ...base,
    newerRevealed: sigNewer !== null,
    olderRevealed: sigOlder !== null,
    sigNewer,
    sigOlder,
    actions,
    state: match.stateJson,
  };
}

function toQueueTicketView(ticket: PvpTicketRecord) {
  return {
    ticketId: ticket.id,
    chainId: ticket.chainId,
    contract: ticket.contract,
    wallet: ticket.wallet,
    mode: ticket.mode,
    tierUnits: ticket.tierUnits,
    queueIndex: ticket.queueIndex,
    status: ticket.status,
    matchId: ticket.matchId,
    queuedAt: ticket.queuedAt.toISOString(),
  };
}

function toDirectTicketView(ticket: PvpTicketRecord) {
  return {
    ticketId: ticket.id,
    chainId: ticket.chainId,
    contract: ticket.contract,
    tierUnits: ticket.tierUnits,
    creatorWallet: ticket.wallet,
    invitedWallet: ticket.invitedWallet,
    status: ticket.status,
    matchId: ticket.matchId,
    queuedAt: ticket.queuedAt.toISOString(),
  };
}

function toMatchSummary(match: PvpMatchRecord) {
  return {
    matchId: match.id,
    chainId: match.chainId,
    contract: match.contract,
    mode: match.mode,
    tierUnits: match.tierUnits,
    status: match.status,
    seatToAct: match.seatToAct,
    walletNewer: match.walletNewer,
    walletOlder: match.walletOlder,
    ticketNewer: match.ticketNewer,
    ticketOlder: match.ticketOlder,
    refundAfter: match.refundAfter.toISOString(),
    createdAt: match.createdAt.toISOString(),
  };
}

function toHistoryItem(wallet: string, match: PvpMatchRecord) {
  const isSelf = match.walletNewer === match.walletOlder;
  const isNewer = wallet === match.walletNewer;
  const mySeat: PvpSeat = isNewer ? 0 : 1;
  const opponent = isNewer ? match.walletOlder : match.walletNewer;

  let outcome: 'win' | 'lose' | 'push' | 'refunded' | 'self';
  let netUnits: number;
  if (match.status === 'refunded') {
    outcome = 'refunded';
    netUnits = 0;
  } else if (isSelf) {
    outcome = match.result === 'push' ? 'push' : 'self';
    netUnits = (match.payoutNewer ?? 0) + (match.payoutOlder ?? 0) - match.tierUnits * 2;
  } else if (match.result === 'push') {
    outcome = 'push';
    netUnits = 0;
  } else {
    const won =
      (isNewer && match.result === 'newer') || (!isNewer && match.result === 'older');
    outcome = won ? 'win' : 'lose';
    const myPayout = isNewer ? (match.payoutNewer ?? 0) : (match.payoutOlder ?? 0);
    netUnits = myPayout - match.tierUnits;
  }

  return {
    matchId: match.id,
    chainId: match.chainId,
    contract: match.contract,
    mode: match.mode,
    tierUnits: match.tierUnits,
    status: match.status,
    mySeat,
    opponent,
    outcome,
    netUnits,
    feeUnits: match.feeUnits,
    settleTx: match.settleTx,
    createdAt: match.createdAt.toISOString(),
  };
}

function parseScopeFilter(c: Context): PvpScopeFilter {
  const scope: PvpScopeFilter = {};
  const chainIdRaw = c.req.query('chainId');
  if (chainIdRaw !== undefined && chainIdRaw !== '') {
    if (!UINT_RE.test(chainIdRaw)) {
      throw new HttpError(400, 'Invalid chainId');
    }
    const chainId = Number(chainIdRaw);
    if (!Number.isSafeInteger(chainId)) {
      throw new HttpError(400, 'Invalid chainId');
    }
    scope.chainId = chainId;
  }

  const contractRaw = c.req.query('contract');
  if (contractRaw !== undefined && contractRaw !== '') {
    if (!isValidAddress(contractRaw)) {
      throw new HttpError(400, 'Invalid contract address');
    }
    scope.contract = normalizeAddress(contractRaw);
  }

  return scope;
}

function parseUintParam(raw: string | undefined, label: string): number {
  if (!raw || !UINT_RE.test(raw)) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new HttpError(400, `Invalid ${label}`);
  }
  return value;
}

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new HttpError(400, 'Expected a JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Expected a JSON object');
  }
  return body as Record<string, unknown>;
}
