import { randomBytes } from 'node:crypto';
import type { Identity } from '../identity';
import { FabricMessageSchema } from '../runtime';
import type { Fabric, FabricSignal } from '../runtime';

export type Signals = {
  invalidateIdentity: (principal: string) => boolean;
  invalidateTag: (tag: string) => number;
  nudge: (principal: string, channel: string) => void;
  adopt: (principal: string) => void;
  deliver: (principal: string, channel: string, payload?: unknown) => boolean;
};

export type SignalDeps = {
  fabric: Fabric | undefined;
  identity: Pick<Identity, 'invalidate' | 'invalidateTag'>;
  reset: (principal: string) => boolean;
  adopt: (principal: string) => void;
  adoptAll: () => void;
  deliver: (principal: string, channel: string, payload?: unknown) => boolean;
  forgetSessions?: (principal: string) => void;
};

export const buildSignals = ({ fabric, identity, reset, adopt, adoptAll, deliver, forgetSessions }: SignalDeps): Signals => {
  const origin = randomBytes(8).toString('hex');
  // Who somebody is changed, and so may whether they are still signed in (a
  // suspension): a token of theirs this process remembers is asked about again.
  const applyInvalidateIdentity = (principal: string): boolean => {
    forgetSessions?.(principal);
    const forgotten = identity.invalidate(principal);
    reset(principal);
    return forgotten;
  };
  // Adopts and does not reset, unlike `invalidateIdentity`: what a tenant's
  // people may reach changed, not who they are, and a reset would discard what
  // they were in the middle of. Every living shell adopts, not only those of
  // the records forgotten: a shell outlives its record, and one whose record
  // was dropped wears no tag to be found by.
  const applyInvalidateTag = (tag: string): number => {
    const forgotten = identity.invalidateTag(tag).length;
    adoptAll();
    return forgotten;
  };
  const applyNudge = (principal: string, channel: string): void => {
    deliver(principal, channel);
  };
  const publish = wireFabric(fabric, origin, {
    invalidateIdentity: applyInvalidateIdentity,
    invalidateTag: applyInvalidateTag,
    nudge: applyNudge,
    adopt,
  });

  return {
    invalidateIdentity: (principal) => {
      const forgotten = applyInvalidateIdentity(principal);
      publish({ kind: 'invalidate-identity', principal });
      return forgotten;
    },
    invalidateTag: (tag) => {
      const forgotten = applyInvalidateTag(tag);
      publish({ kind: 'invalidate-tag', tag });
      return forgotten;
    },
    nudge: (principal, channel) => {
      applyNudge(principal, channel);
      publish({ kind: 'nudge', principal, channel });
    },
    adopt: (principal) => {
      adopt(principal);
      publish({ kind: 'adopt', principal });
    },
    // The payload stays in this process. Across processes only the channel is
    // said, and a shell there reads again under its own policy.
    deliver: (principal, channel, payload) => {
      const local = deliver(principal, channel, payload);
      publish({ kind: 'nudge', principal, channel });
      return local;
    },
  };
};

// The appliers never publish: a remote signal that was published again when
// applied would circle between processes without end.
export type FabricApply = {
  invalidateIdentity: (principal: string) => void;
  invalidateTag: (tag: string) => void;
  nudge: (principal: string, channel: string) => void;
  adopt: (principal: string) => void;
};

export const wireFabric = (
  fabric: Fabric | undefined,
  origin: string,
  apply: FabricApply,
): ((signal: FabricSignal) => void) => {
  if (fabric === undefined) return () => {};

  let refusalSaid = false;

  fabric.subscribe((handed) => {
    const parsed = FabricMessageSchema.safeParse(handed);
    if (!parsed.success) {
      if (refusalSaid) return;
      refusalSaid = true;
      const wrong = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(the message)'}: ${issue.message}`).join('; ');
      console.error(`[moss:fabric] the transport handed over what is not a message, and it was dropped (${wrong}). Said once: what follows it and does not parse is dropped without a line.`);
      return;
    }
    const message = parsed.data;
    if (message.origin === origin) return;
    try {
      switch (message.kind) {
        case 'invalidate-identity':
          apply.invalidateIdentity(message.principal);
          break;
        case 'invalidate-tag':
          apply.invalidateTag(message.tag);
          break;
        case 'nudge':
          apply.nudge(message.principal, message.channel);
          break;
        case 'adopt':
          apply.adopt(message.principal);
          break;
      }
    } catch (err) {
      console.error('[moss:fabric] a remote signal failed to apply', err);
    }
  });

  return (signal) => {
    try {
      fabric.publish({ ...signal, origin });
    } catch (err) {
      console.error('[moss:fabric] publish failed', err);
    }
  };
};
