// Tests folder tree: admin folder CRUD.
//
// Folders are navigation only. They mirror the client's reference layout
// (GP License Exam / DHA-GP, Specialist License Exam / Dermatology / DHA Exam,
// General Mock Tests) and are global, not per course. Who may see or sit a
// paper is still decided exactly as before — course, course type, published,
// and the `mock` entitlement. Students do not see folders: the student
// test endpoints are unchanged and ignore Test.folderId.
//
// The tree is small (about a hundred rows), so every handler reads it whole
// and works in memory: one query instead of a recursive CTE, and the pure
// helpers below are unit-tested without a database.

const prisma = require('../db');

const MAX_NAME_LENGTH = 120;
const FOLDER_ORDER = [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }];
const FOLDER_SELECT = { id: true, name: true, parentId: true, sortOrder: true };

// ── pure helpers (unit-tested in testFolder.test.js) ──

/** Trimmed name with inner runs of whitespace collapsed; null if unusable. */
function normaliseName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length === 0 || name.length > MAX_NAME_LENGTH) return null;
  return name;
}

/** `null` for a top-level parent, an integer id, or `undefined` when invalid. */
function parseParentId(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'root' || raw === 'null') return null;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function sortFolders(list) {
  return [...list].sort((a, b) => (a.sortOrder - b.sortOrder)
    || String(a.name).localeCompare(String(b.name))
    || (a.id - b.id));
}

/** Children of `parentId` (null = top level), in display order. */
function childrenOf(folders, parentId) {
  return sortFolders(folders.filter((f) => (f.parentId ?? null) === (parentId ?? null)));
}

/**
 * Root → folder, inclusive, as [{ id, name }]. Empty for the root itself or an
 * unknown id. Stops on a cycle rather than looping (the API never makes one,
 * but a hand-edited row must not hang a request).
 */
function pathTo(folders, folderId) {
  if (folderId === null || folderId === undefined) return [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const path = [];
  const seen = new Set();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift({ id: current.id, name: current.name });
    current = current.parentId == null ? null : byId.get(current.parentId);
  }
  return path;
}

/** True when `newParentId` is `folderId` itself or one of its descendants. */
function wouldCreateCycle(folders, folderId, newParentId) {
  if (newParentId === null || newParentId === undefined) return false;
  return pathTo(folders, newParentId).some((p) => p.id === folderId);
}

/**
 * Tests per folder, own and including every descendant.
 * `directCounts` is a Map folderId -> count (null key = unfiled, ignored).
 */
function subtreeCounts(folders, directCounts) {
  const totals = new Map();
  const visit = (id, trail) => {
    if (totals.has(id)) return totals.get(id);
    if (trail.has(id)) return 0; // cycle guard
    trail.add(id);
    let sum = directCounts.get(id) ?? 0;
    for (const child of folders) {
      if (child.parentId === id) sum += visit(child.id, trail);
    }
    totals.set(id, sum);
    return sum;
  };
  for (const f of folders) visit(f.id, new Set());
  return totals;
}

/** Nested tree for the admin "tree" view. */
function buildTree(folders, decorate = (f) => f) {
  const build = (parentId, trail) => childrenOf(folders, parentId)
    .filter((f) => !trail.has(f.id))
    .map((f) => ({ ...decorate(f), children: build(f.id, new Set([...trail, f.id])) }));
  return build(null, new Set());
}

/** Map folderId -> count from rows of { folderId }. */
function countByFolder(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = row.folderId ?? null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function badRequest(res, message) {
  return res.status(400).json({ error: { message } });
}

async function loadAllFolders() {
  return prisma.testFolder.findMany({ select: FOLDER_SELECT, orderBy: FOLDER_ORDER });
}

/**
 * Same name under the same parent, ignoring case. Postgres treats NULL
 * parents as distinct in the unique index, so top-level clashes are only
 * caught here.
 */
async function findSiblingNamed(parentId, name, exceptId = null) {
  return prisma.testFolder.findFirst({
    where: {
      parentId,
      name: { equals: name, mode: 'insensitive' },
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true, name: true },
  });
}

function isUniqueViolation(error) {
  return error && error.code === 'P2002';
}


// ── admin ──

// GET /api/admin/test-folders[?parentId=<id|root>]
//
// Always returns every folder (flat, with counts) and the nested `tree`, plus
// `unfiledCount` — tests with no folder. With `parentId`, also `children` of
// that parent and its breadcrumb `path`.
async function listFolders(req, res) {
  try {
    let parentId;
    const wantsChildren = req.query.parentId !== undefined;
    if (wantsChildren) {
      parentId = parseParentId(req.query.parentId);
      if (parentId === undefined) return badRequest(res, 'parentId must be a folder id or "root"');
    }

    const [folders, testRows] = await Promise.all([
      loadAllFolders(),
      prisma.test.findMany({ select: { folderId: true } }),
    ]);

    const direct = countByFolder(testRows);
    const totals = subtreeCounts(folders, direct);
    const decorate = (f) => ({
      ...f,
      childCount: folders.filter((c) => c.parentId === f.id).length,
      testCount: direct.get(f.id) ?? 0,
      totalTestCount: totals.get(f.id) ?? 0,
    });

    const body = {
      folders: sortFolders(folders).map(decorate),
      tree: buildTree(folders, decorate),
      unfiledCount: direct.get(null) ?? 0,
    };

    if (wantsChildren) {
      if (parentId !== null && !folders.some((f) => f.id === parentId)) {
        return res.status(404).json({ error: { message: 'Folder not found' } });
      }
      body.parentId = parentId;
      body.path = pathTo(folders, parentId);
      body.children = childrenOf(folders, parentId).map(decorate);
    }

    return res.status(200).json(body);
  } catch (error) {
    console.error('listTestFolders error:', error);
    return res.status(500).json({ error: { message: 'Failed to load test folders' } });
  }
}

// POST /api/admin/test-folders   { name, parentId?, sortOrder? }
async function createFolder(req, res) {
  try {
    const body = req.body ?? {};
    const name = normaliseName(body.name);
    if (!name) return badRequest(res, `name is required (at most ${MAX_NAME_LENGTH} characters)`);

    const parentId = parseParentId(body.parentId);
    if (parentId === undefined) return badRequest(res, 'parentId must be a folder id or null');

    if (parentId !== null) {
      const parent = await prisma.testFolder.findUnique({ where: { id: parentId }, select: { id: true } });
      if (!parent) return res.status(404).json({ error: { message: 'Parent folder not found' } });
    }

    let sortOrder;
    if (body.sortOrder !== undefined && body.sortOrder !== null) {
      sortOrder = Number(body.sortOrder);
      if (!Number.isInteger(sortOrder)) return badRequest(res, 'sortOrder must be an integer');
    } else {
      // New folders go to the end of their siblings.
      const last = await prisma.testFolder.findFirst({
        where: { parentId }, orderBy: { sortOrder: 'desc' }, select: { sortOrder: true },
      });
      sortOrder = last ? last.sortOrder + 1 : 0;
    }

    const clash = await findSiblingNamed(parentId, name);
    if (clash) {
      return res.status(409).json({ error: { message: `A folder named "${clash.name}" already exists here` } });
    }

    const folder = await prisma.testFolder.create({
      data: { name, parentId, sortOrder },
      select: FOLDER_SELECT,
    });
    return res.status(201).json({ folder });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: { message: 'A folder with that name already exists here' } });
    }
    console.error('createTestFolder error:', error);
    return res.status(500).json({ error: { message: 'Failed to create the folder' } });
  }
}

// PATCH /api/admin/test-folders/:folderId   { name?, sortOrder?, parentId? }
//
// Rename, reorder, or move under another parent (never under itself or one
// of its own descendants).
async function updateFolder(req, res) {
  try {
    const folderId = Number(req.params.folderId);
    if (!Number.isInteger(folderId)) return badRequest(res, 'Invalid folder id');

    const folders = await loadAllFolders();
    const folder = folders.find((f) => f.id === folderId);
    if (!folder) return res.status(404).json({ error: { message: 'Folder not found' } });

    const body = req.body ?? {};
    const data = {};

    if (body.name !== undefined) {
      const name = normaliseName(body.name);
      if (!name) return badRequest(res, `name cannot be empty (at most ${MAX_NAME_LENGTH} characters)`);
      data.name = name;
    }

    if (body.sortOrder !== undefined) {
      const sortOrder = Number(body.sortOrder);
      if (!Number.isInteger(sortOrder)) return badRequest(res, 'sortOrder must be an integer');
      data.sortOrder = sortOrder;
    }

    if (body.parentId !== undefined) {
      const parentId = parseParentId(body.parentId);
      if (parentId === undefined) return badRequest(res, 'parentId must be a folder id or null');
      if (parentId !== null && !folders.some((f) => f.id === parentId)) {
        return res.status(404).json({ error: { message: 'Parent folder not found' } });
      }
      if (wouldCreateCycle(folders, folderId, parentId)) {
        return badRequest(res, 'A folder cannot be moved inside itself');
      }
      data.parentId = parentId;
    }

    if (Object.keys(data).length === 0) return badRequest(res, 'Nothing to update');

    const finalParent = data.parentId !== undefined ? data.parentId : folder.parentId;
    const finalName = data.name ?? folder.name;
    if (data.name !== undefined || data.parentId !== undefined) {
      const clash = await findSiblingNamed(finalParent, finalName, folderId);
      if (clash) {
        return res.status(409).json({ error: { message: `A folder named "${clash.name}" already exists there` } });
      }
    }

    const updated = await prisma.testFolder.update({
      where: { id: folderId }, data, select: FOLDER_SELECT,
    });
    return res.status(200).json({ folder: updated });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({ error: { message: 'A folder with that name already exists there' } });
    }
    console.error('updateTestFolder error:', error);
    return res.status(500).json({ error: { message: 'Failed to update the folder' } });
  }
}

// POST /api/admin/test-folders/reorder   { parentId: id|null, orderedIds: [..] }
//
// orderedIds must be exactly the children of parentId; they get sortOrder
// 0, 1, 2 … in that order.
async function reorderFolders(req, res) {
  try {
    const body = req.body ?? {};
    const parentId = parseParentId(body.parentId);
    if (parentId === undefined) return badRequest(res, 'parentId must be a folder id or null');
    if (!Array.isArray(body.orderedIds) || body.orderedIds.length === 0) {
      return badRequest(res, 'orderedIds must be a non-empty list of folder ids');
    }
    const ids = body.orderedIds.map(Number);
    if (ids.some((id) => !Number.isInteger(id)) || new Set(ids).size !== ids.length) {
      return badRequest(res, 'orderedIds must be distinct folder ids');
    }

    const siblings = await prisma.testFolder.findMany({ where: { parentId }, select: { id: true } });
    const siblingIds = new Set(siblings.map((s) => s.id));
    if (siblingIds.size !== ids.length || ids.some((id) => !siblingIds.has(id))) {
      return badRequest(res, 'orderedIds must list every folder under that parent, and only those');
    }

    await prisma.$transaction(ids.map((id, index) => prisma.testFolder.update({
      where: { id }, data: { sortOrder: index }, select: { id: true },
    })));

    return res.status(200).json({ parentId, orderedIds: ids });
  } catch (error) {
    console.error('reorderTestFolders error:', error);
    return res.status(500).json({ error: { message: 'Failed to reorder the folders' } });
  }
}

// DELETE /api/admin/test-folders/:folderId
//
// Only an empty folder: no sub-folders, no tests. Anything else is a 409 with
// the counts, so nothing is ever silently unfiled or cascaded away.
async function deleteFolder(req, res) {
  try {
    const folderId = Number(req.params.folderId);
    if (!Number.isInteger(folderId)) return badRequest(res, 'Invalid folder id');

    const folder = await prisma.testFolder.findUnique({ where: { id: folderId }, select: FOLDER_SELECT });
    if (!folder) return res.status(404).json({ error: { message: 'Folder not found' } });

    const [childCount, testCount] = await Promise.all([
      prisma.testFolder.count({ where: { parentId: folderId } }),
      prisma.test.count({ where: { folderId } }),
    ]);
    if (childCount > 0 || testCount > 0) {
      const parts = [];
      if (childCount > 0) parts.push(`${childCount} folder${childCount === 1 ? '' : 's'}`);
      if (testCount > 0) parts.push(`${testCount} test${testCount === 1 ? '' : 's'}`);
      return res.status(409).json({
        error: { message: `"${folder.name}" still holds ${parts.join(' and ')}. Move or delete them first.` },
        childCount, testCount,
      });
    }

    await prisma.testFolder.delete({ where: { id: folderId } });
    return res.status(200).json({ deleted: true, folderId });
  } catch (error) {
    // A test or child folder added between the count and the delete.
    if (error && error.code === 'P2003') {
      return res.status(409).json({ error: { message: 'The folder is no longer empty. Reload and try again.' } });
    }
    console.error('deleteTestFolder error:', error);
    return res.status(500).json({ error: { message: 'Failed to delete the folder' } });
  }
}


module.exports = {
  listFolders, createFolder, updateFolder, reorderFolders, deleteFolder,
  // pure helpers, exported for tests and the seed script
  normaliseName, parseParentId, childrenOf, pathTo, wouldCreateCycle,
  subtreeCounts, buildTree, countByFolder, MAX_NAME_LENGTH,
};
