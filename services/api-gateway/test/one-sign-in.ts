/** For Prisma doubles: an account with one sign-in, so its session reaches all it holds. */
export const SESSION_ID = '99999999-9999-4999-8999-999999999999';

export const ONE_SIGN_IN = {
  authSession: {
    findFirst: async ({ where }: { where: { id: string } }) =>
      where.id === SESSION_ID ? { identityLink: null, user: { personalSignInLostAt: null } } : null,
  },
  identityLink: { count: async () => 0, findMany: async () => [] },
  accountAddress: { findUnique: async () => null },
};

/** The same, where a method is given what a session reaches. */
export const REACHES_ALL = { signInId: null, personal: false, limited: false };
