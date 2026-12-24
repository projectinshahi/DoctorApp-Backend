// services/avatar.service.js
//
// Where profile pictures live on Cloudinary, and removing one when its account
// is deleted.
//
// users.avatarUrl is whatever the student sent to PUT /users/me, so it proves
// nothing: it can name lesson media or another student's picture. The folder
// does. The upload signature covers it, so a student can only upload into
// user-avatars/<their own id>/, and only a URL in that folder is acted on.
//
// Pictures uploaded before the folders were per student sit directly in
// user-avatars/ with a random name. Nothing ties those to one account, so they
// are left alone.
const cloudinary = require('../config/cloudinary');

const AVATAR_ROOT = 'user-avatars';

// The student is waiting on the delete request; the SDK's default is 60 s.
const DELETE_TIMEOUT_MS = 5000;

const avatarFolder = (userId) => `${AVATAR_ROOT}/${userId}`;

/**
 * The public_id behind `url` when it is certainly this user's own avatar, else
 * null. Matches only the plain secure_url an upload returns: no
 * transformations, encoding, query string or deeper path.
 */
function ownAvatarPublicId(url, userId) {
  const cloudName = cloudinary.config().cloud_name;
  if (typeof url !== 'string' || !cloudName || !Number.isInteger(userId)) return null;

  const prefix = `https://res.cloudinary.com/${cloudName}/image/upload/`;
  if (!url.startsWith(prefix)) return null;

  const match = /^(?:v\d+\/)?(user-avatars\/(\d+)\/[A-Za-z0-9_-]+)\.[A-Za-z0-9]+$/
    .exec(url.slice(prefix.length));
  return match && match[2] === String(userId) ? match[1] : null;
}

/**
 * Deletes the user's own avatar; anything else is ignored. Never throws: the
 * account is already gone by now. Logs carry no id, URL or SDK message, since
 * those can identify the student.
 */
async function deleteOwnAvatar(url, userId) {
  try {
    const publicId = ownAvatarPublicId(url, userId);
    if (!publicId) return;

    const { result } = await cloudinary.uploader.destroy(publicId, {
      resource_type: 'image',
      invalidate: true, // drop the CDN copies too
      timeout: DELETE_TIMEOUT_MS,
    });
    if (result !== 'ok' && result !== 'not found') {
      console.error('[account] avatar delete refused by Cloudinary');
    }
  } catch (error) {
    // The SDK rejects with { error: {...} } or the error itself.
    const code = Number((error?.error ?? error)?.http_code) || 'none';
    console.error(`[account] avatar delete failed (http code: ${code})`);
  }
}

module.exports = { avatarFolder, ownAvatarPublicId, deleteOwnAvatar, DELETE_TIMEOUT_MS };
