type Revision = { count: number; isTold: boolean };

const revisions = new WeakMap<object, Revision>();

// `isTold`: nothing in the store can change without a call that moves its revision.
export const bumpRevision = (store: object, isTold = true): void => {
  revisions.set(store, { count: (revisions.get(store)?.count ?? 0) + 1, isTold });
};

// How often what is in a store changed. None: it is a store nova did not make, or one that can change unnoticed.
export const revisionOf = (store: object): number | undefined => {
  const revision = revisions.get(store);
  return revision?.isTold === true ? revision.count : undefined;
};
