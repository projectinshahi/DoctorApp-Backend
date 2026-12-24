// services/account.service.js
//
// Permanent deletion of a student account. Shared by the student's own
// DELETE /api/users/me and the admin's DELETE /admin/students/:id, so both
// remove exactly the same rows.

const prisma = require('../db');
const { deleteOwnAvatar } = require('./avatar.service');

// Progress, attempts, saved items, comments, reports, notifications, FCM
// tokens and daily quizzes cascade from the user row. Sessions and
// subscriptions are ON DELETE RESTRICT, so they are deleted first, in the same
// transaction — a failure part way leaves the account untouched rather than
// half-erased. Deleting the sessions also ends any live login at once
// (authenticateStudent looks the session up on every request).
//
// The profile picture is on Cloudinary, outside the transaction. Its URL is
// read while the row still exists, and the file goes only once the rows have:
// a failed transaction must not cost a live account its picture.
async function deleteUserAccount(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { avatarUrl: true },
  });

  await prisma.$transaction([
    prisma.session.deleteMany({ where: { userId } }),
    prisma.subscription.deleteMany({ where: { userId } }),
    prisma.user.delete({ where: { id: userId } }),
  ]);

  await deleteOwnAvatar(user?.avatarUrl, userId);
}

module.exports = { deleteUserAccount };
