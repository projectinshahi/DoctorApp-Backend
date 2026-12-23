const cloudinary = require('../config/cloudinary');
const { questionPoolWhere } = require('./quiz.controller');

const prisma = require('../db');

const VALID_LESSON_TYPES = ['video', 'text', 'quiz'];
const VALID_ACCESS_TYPES = ['free', 'premium'];
const VALID_VIDEO_SOURCES = ['ai', 'teacher'];
const VALID_STATUSES = ['draft', 'published', 'archived'];
const VALID_VIDEO_STATUSES = ['draft', 'published'];


const VIDEO_SELECT = {
  id: true,
  title: true,
  description: true,
  videoUrl: true,
  videoPublicId: true,
  thumbnailUrl: true,
  durationSeconds: true,
  displayOrder: true,
  accessType: true,
  status: true,
  // Read-only: counted by the student app, shown in the panel.
  viewCount: true,
};

const LESSON_SELECT = {
  id: true,
  chapterId: true,
  title: true,
  description: true,
  type: true,
  videoUrl: true,
  videoPublicId: true,
  thumbnailUrl: true,
  thumbnailPublicId: true,
  noteUrl: true,
  notePublicId: true,
  noteFileType: true,
  // Written from video 1, so the panel can show the lesson's length without
  // re-reading the video list.
  durationSeconds: true,
  content: true,
  quizId: true,
  quiz: {
    select: { id: true, title: true, subjectId: true, topicId: true, examTag: true, questionCount: true, status: true },
  },
  videos: {
    select: VIDEO_SELECT,
    orderBy: { displayOrder: 'asc' },
  },
  // The decks filed against this lesson. Read-only here — a deck is created
  // and edited on the Rapid Recall screen, which already has a lesson
  // picker. The panel only needs to show what is attached.
  rapidRecalls: {
    select: { id: true, title: true, status: true, displayOrder: true },
    orderBy: { displayOrder: 'asc' },
  },
  displayOrder: true,
  isFreePreview: true,
  accessType: true,
  status: true,
  videoSource: true,
  lessonPlans: {
    select: {
      plan: { select: { id: true, title: true, description: true, price: true, durationDays: true, isActive: true } },
    },
  },
  createdAt: true,
  updatedAt: true,
};

// The join rows are a storage detail. Every response flattens them to
// `plans` (full objects) + `planIds`, and keeps `planId` as the first id so
// clients written against the single-plan API keep working.
function shapeLesson(lesson) {
  if (!lesson) return lesson;
  const { lessonPlans = [], ...rest } = lesson;
  const plans = lessonPlans.map((lp) => lp.plan);
  return {
    ...rest,
    // Quiz lessons carry a Quiz ref; `content` stays in the schema for older
    // rows but is no longer written for them.
    quiz: rest.quiz ?? null,
    plans,
    planIds: plans.map((p) => p.id),
    planId: plans.length ? plans[0].id : null,
    plan: plans.length ? plans[0] : null,
  };
}


// A chapter hangs off either the course or a course type — resolve either way.
async function resolveCourseIdForChapter(chapterId) {
  const chapter = await prisma.chapter.findUnique({
    where: { id: chapterId },
    select: { courseId: true, courseType: { select: { courseId: true } } },
  });
  return chapter?.courseId ?? chapter?.courseType?.courseId ?? null;
}

// Reads the plan selection off a request body.
//   planIds: [2, 5]  -> the multi-plan shape
//   planId: 2        -> legacy single plan, treated as a one-item list
//   planId: null     -> explicit "any active subscription"
// Returns { provided, ids, error }. `provided` is false when the body says
// nothing about plans, so an update leaves the existing links alone.
function readPlanIds(body) {
  if (body.planIds !== undefined) {
    if (body.planIds === null) return { provided: true, ids: [] };
    if (!Array.isArray(body.planIds)) {
      return { provided: true, ids: [], error: 'planIds must be an array of integers' };
    }
    const ids = [];
    for (const raw of body.planIds) {
      const id = Number(raw);
      if (!Number.isInteger(id)) {
        return { provided: true, ids: [], error: 'planIds must be an array of integers' };
      }
      if (!ids.includes(id)) ids.push(id);
    }
    return { provided: true, ids };
  }

  if (body.planId !== undefined) {
    if (body.planId === null) return { provided: true, ids: [] };
    const id = Number(body.planId);
    if (!Number.isInteger(id)) {
      return { provided: true, ids: [], error: 'planId must be an integer' };
    }
    return { provided: true, ids: [id] };
  }

  return { provided: false, ids: [] };
}

// Every selected plan must exist and belong to the lesson's own course, and
// plans only mean anything on a premium lesson.
async function validatePlansForLesson(planIds, effectiveAccessType, chapterId) {
  if (planIds.length === 0) return null;

  if (effectiveAccessType !== 'premium') {
    return 'plans can only be set when accessType is premium';
  }

  const courseId = await resolveCourseIdForChapter(chapterId);
  if (courseId === null) return 'Cannot resolve the course for this lesson';

  const plans = await prisma.plan.findMany({
    where: { id: { in: planIds } },
    select: { id: true, courseId: true },
  });

  const found = new Map(plans.map((p) => [p.id, p]));
  for (const id of planIds) {
    const plan = found.get(id);
    if (!plan) return `Plan ${id} not found`;
    if (plan.courseId !== courseId) {
      return `Plan ${id} belongs to course ${plan.courseId}, but this lesson is in course ${courseId}`;
    }
  }

  return null;
}

// Reads the quiz selection off a request body, matching readPlanIds' shape.
//   quizId: 7    -> link this quiz
//   quizId: null -> unlink
// `provided` is false when the body says nothing, so an update leaves the
// existing link alone.
// `videos` absent means "leave them alone"; `[]` or null means "remove them
// all". Order is the array's own order, so the panel reorders by reordering
// the list rather than sending an index per row.
//
// Each row is free or premium. A row that does not say keeps what the video
// with that link already had (`previous`: videoUrl -> { accessType, status }),
// and a new one is premium — so a panel built before per-video access can
// re-save a lesson without opening a paid video, and nothing opens itself by
// default.
//
// `status` (draft | published) works the same way, new rows published. The
// lesson's own status then overrides it: see videoStatusesFor.
function readVideos(body, previous = new Map()) {
  if (body.videos === undefined) return { provided: false, rows: [] };
  if (body.videos === null) return { provided: true, rows: [] };
  if (!Array.isArray(body.videos)) {
    return { provided: true, rows: [], error: 'videos must be an array' };
  }

  const rows = [];
  for (let i = 0; i < body.videos.length; i += 1) {
    const raw = body.videos[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { provided: true, rows: [], error: `videos[${i}] must be an object` };
    }

    const url = typeof raw.videoUrl === 'string' ? raw.videoUrl.trim() : '';
    if (!url) {
      return { provided: true, rows: [], error: `videos[${i}].videoUrl is required` };
    }

    let durationSeconds = null;
    if (raw.durationSeconds !== undefined && raw.durationSeconds !== null) {
      const n = Number(raw.durationSeconds);
      if (!Number.isFinite(n) || n < 0) {
        return { provided: true, rows: [], error: `videos[${i}].durationSeconds must be a number` };
      }
      durationSeconds = Math.round(n);
    }

    if (raw.accessType !== undefined && raw.accessType !== null && !VALID_ACCESS_TYPES.includes(raw.accessType)) {
      return { provided: true, rows: [], error: `videos[${i}].accessType must be 'free' or 'premium'` };
    }
    if (raw.status !== undefined && raw.status !== null && !VALID_VIDEO_STATUSES.includes(raw.status)) {
      return { provided: true, rows: [], error: `videos[${i}].status must be 'draft' or 'published'` };
    }

    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null;
    const description = typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim()
      : null;
    rows.push({
      title,
      description,
      videoUrl: url,
      videoPublicId: raw.videoPublicId ?? null,
      thumbnailUrl: raw.thumbnailUrl ?? null,
      durationSeconds,
      displayOrder: i,
      accessType: raw.accessType ?? previous.get(url)?.accessType ?? 'premium',
      status: raw.status ?? previous.get(url)?.status ?? 'published',
    });
  }
  return { provided: true, rows };
}

// The lesson's status comes first. A lesson that is not published has only
// draft videos — drafting a lesson drafts everything in it. Publishing a lesson
// publishes every video in it, so a lesson never goes live empty because its
// videos were drafted along with it. Only while the lesson stays published does
// each video keep its own draft / published.
function videoStatusesFor(rows, lessonStatus, wasPublished) {
  if (lessonStatus !== 'published') return rows.map((row) => ({ ...row, status: 'draft' }));
  if (!wasPublished) return rows.map((row) => ({ ...row, status: 'published' }));
  return rows;
}

// The nested write that makes a lesson's videos exactly `rows`. A row whose
// link the lesson already has updates that video in place — same id — so its
// view count and the students' bookmarks on it survive the save. Only links
// that are new are created, and only videos left out are deleted.
function videoListWrite(rows, existing) {
  const idsByUrl = new Map();
  for (const v of existing) {
    if (!idsByUrl.has(v.videoUrl)) idsByUrl.set(v.videoUrl, []);
    idsByUrl.get(v.videoUrl).push(v.id);
  }
  const update = [];
  const create = [];
  for (const row of rows) {
    const id = idsByUrl.get(row.videoUrl)?.shift();
    if (id === undefined) create.push(row);
    else update.push({ where: { id }, data: row });
  }
  // Named ids, not "everything not kept": Prisma does not promise the order of
  // nested writes, and a notIn filter run after `create` would delete the
  // videos this same save just added.
  const kept = new Set(update.map((u) => u.where.id));
  return {
    deleteMany: { id: { in: existing.map((v) => v.id).filter((id) => !kept.has(id)) } },
    update,
    create,
  };
}

// The lesson's own video columns track video 1. Everything already written
// against them — the home feed, saved lessons, the course tree, the student
// app's player — keeps reading one video and gets the right one.
//
// thumbnailUrl is deliberately not mirrored: that column is the lesson's
// cover image, which the admin sets separately on the lesson form.
//
// Video 1 is the first PUBLISHED one: those columns reach students directly,
// so a draft video must never be what they point at.
function mirrorFirstVideo(rows) {
  const first = rows.find((row) => (row.status ?? 'published') === 'published') ?? null;
  return {
    videoUrl: first ? first.videoUrl : null,
    videoPublicId: first ? first.videoPublicId : null,
    durationSeconds: first ? first.durationSeconds : null,
  };
}

function readQuizId(body) {
  if (body.quizId === undefined) return { provided: false, id: null };
  if (body.quizId === null) return { provided: true, id: null };
  const id = Number(body.quizId);
  if (!Number.isInteger(id)) {
    return { provided: true, id: null, error: 'quizId must be an integer or null' };
  }
  return { provided: true, id };
}

// A quiz has to exist, has to be active, and can only be served by one
// lesson (the column is unique — catch it here rather than letting Prisma
// throw a raw constraint error).
//
// It is NOT limited to a quiz-type lesson any more: a lesson is a container
// that can hold videos and a quiz together, and `type` only says which of
// them it leads with.
async function validateQuizForLesson(quizId, lessonId) {
  if (quizId === null) return null;

  const quiz = await prisma.quiz.findUnique({
    where: { id: quizId },
    select: { id: true, status: true, lesson: { select: { id: true } } },
  });
  if (!quiz) return `Quiz ${quizId} not found`;
  if (quiz.status !== 'active') return `Quiz ${quizId} is inactive`;
  if (quiz.lesson && quiz.lesson.id !== lessonId) {
    return `Quiz ${quizId} is already linked to lesson ${quiz.lesson.id}`;
  }

  return null;
}

// POST /api/chapters/:chapterId/lessons
async function createLesson(req, res) {
  try {
    const chapterId = Number(req.params.chapterId);
    const {
      title, description, type, videoUrl, videoPublicId,
      thumbnailUrl, thumbnailPublicId,
      noteUrl, notePublicId, noteFileType,
      content, displayOrder, isFreePreview, accessType, status, videoSource,
    } = req.body;

    if (isNaN(chapterId)) {
      return res.status(400).json({ error: { message: 'Invalid chapter id' } });
    }

    const chapter = await prisma.chapter.findUnique({ where: { id: chapterId } });
    if (!chapter) {
      return res.status(404).json({ error: { message: 'Chapter not found' } });
    }

    if (!title || typeof title !== 'string' || title.trim().length === 0) {
      return res.status(400).json({ error: { message: 'Title is required' } });
    }

    if (description !== undefined && description !== null && typeof description !== 'string') {
      return res.status(400).json({ error: { message: 'Description must be a string' } });
    }

    if (!type || !VALID_LESSON_TYPES.includes(type)) {
      return res.status(400).json({ error: { message: `type must be one of: ${VALID_LESSON_TYPES.join(', ')}` } });
    }

    if (accessType !== undefined && !VALID_ACCESS_TYPES.includes(accessType)) {
      return res.status(400).json({ error: { message: "accessType must be 'free' or 'premium'" } });
    }

    if (videoSource !== undefined && !VALID_VIDEO_SOURCES.includes(videoSource)) {
      return res.status(400).json({ error: { message: "videoSource must be 'ai' or 'teacher'" } });
    }

    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: { message: `status must be one of: ${VALID_STATUSES.join(', ')}` } });
    }

    const selection = readPlanIds(req.body);
    if (selection.error) {
      return res.status(400).json({ error: { message: selection.error } });
    }
    const planError = await validatePlansForLesson(selection.ids, accessType ?? 'free', chapterId);
    if (planError) {
      return res.status(400).json({ error: { message: planError } });
    }

    const quizSelection = readQuizId(req.body);
    if (quizSelection.error) {
      return res.status(400).json({ error: { message: quizSelection.error } });
    }
    const quizError = await validateQuizForLesson(quizSelection.id, null);
    if (quizError) {
      return res.status(400).json({ error: { message: quizError } });
    }

    const videoSelection = readVideos(req.body);
    if (videoSelection.error) {
      return res.status(400).json({ error: { message: videoSelection.error } });
    }
    // A new published lesson keeps each row's own status; a draft one drafts all.
    const lessonStatus = status ?? 'draft';
    videoSelection.rows = videoStatusesFor(videoSelection.rows, lessonStatus, lessonStatus === 'published');

    const lesson = await prisma.lesson.create({
      data: {
        chapterId,
        title: title.trim(),
        description: description !== undefined ? description : null,
        type,
        // A `videos` list wins over the single-video fields: a panel that
        // sends both means the list.
        ...(videoSelection.provided
          ? mirrorFirstVideo(videoSelection.rows)
          : { videoUrl: videoUrl ?? null, videoPublicId: videoPublicId ?? null }),
        thumbnailUrl: thumbnailUrl ?? null,
        thumbnailPublicId: thumbnailPublicId ?? null,
        noteUrl: noteUrl ?? null,
        notePublicId: notePublicId ?? null,
        noteFileType: noteFileType ?? null,
        // A quiz lesson's questions come from its Quiz, never from `content`.
        content: type === 'quiz' ? null : (content ?? null),
        quizId: quizSelection.id,
        displayOrder: displayOrder !== undefined ? Number(displayOrder) : 0,
        isFreePreview: Boolean(isFreePreview) || false,
        accessType: accessType ?? 'free',
        videoSource: videoSource ?? 'ai',
        status: status ?? 'draft',
        lessonPlans: { create: selection.ids.map((id) => ({ planId: id })) },
        videos: { create: videoSelection.rows },
      },
      select: LESSON_SELECT,
    });

    announceLesson(lesson, null, req.body);

    return res.status(201).json({ lesson: shapeLesson(lesson) });
  } catch (error) {
    console.error('Create lesson error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while creating the lesson' } });
  }
}



/**
 * Announces a lesson the moment students can see it.
 *
 * Only on the draft -> published step, and never awaited. Publishing is the
 * deliberate act; a lesson saved repeatedly while being written would
 * otherwise notify the whole course on every save.
 *
 * ponytail: publishing a chapter's worth of lessons in one sitting sends one
 * notification each. If that becomes a complaint, the lazy fix is the
 * `notify: false` flag below, set by default in the panel's bulk publish.
 */
function announceLesson(lesson, previousStatus, body) {
  if (body?.notify === false) return;
  if (lesson.status !== 'published' || previousStatus === 'published') return;
  require('../services/push.service').notifyLessonPublished(lesson).catch(() => {});
}

/**
 * GET /api/lessons?courseId=&courseTypeId=&chapterId=&search=
 *
 * The lesson dropdown behind the Rapid Recall form. A course is built as
 * course -> exam type -> chapter -> lesson, and an admin calls the chapter the
 * subject ("Internal Medicine", "General Surgery"), so filtering by chapterId
 * is filtering by subject.
 *
 * Chapters carry a courseTypeId and leave courseId null — all of them, in live
 * data — so a course is matched through its exam types as well as directly.
 */
async function listLessons(req, res) {
  try {
    const ids = {};
    for (const key of ['courseId', 'courseTypeId', 'chapterId']) {
      if (req.query[key] === undefined || req.query[key] === '') continue;
      const value = Number(req.query[key]);
      if (!Number.isInteger(value)) {
        return res.status(400).json({ error: { message: `${key} must be an integer` } });
      }
      ids[key] = value;
    }

    const where = {};
    if (ids.chapterId !== undefined) {
      where.chapterId = ids.chapterId;
    } else if (ids.courseTypeId !== undefined) {
      where.chapter = { courseTypeId: ids.courseTypeId };
    } else if (ids.courseId !== undefined) {
      where.chapter = {
        OR: [{ courseId: ids.courseId }, { courseType: { courseId: ids.courseId } }],
      };
    }

    const search = (req.query.search ?? '').trim();
    if (search !== '') where.title = { contains: search, mode: 'insensitive' };

    const lessons = await prisma.lesson.findMany({
      where,
      select: {
        id: true, title: true, type: true, status: true, displayOrder: true,
        chapter: { select: { id: true, title: true, courseTypeId: true } },
      },
      orderBy: [{ chapterId: 'asc' }, { displayOrder: 'asc' }],
    });

    return res.status(200).json({ lessons, count: lessons.length });
  } catch (error) {
    console.error('listLessons error:', error);
    return res.status(500).json({ error: { message: 'Failed to list the lessons' } });
  }
}

async function getLesson(req, res) {
  try {
    const lessonId = Number(req.params.id);
    if (isNaN(lessonId)) {
      return res.status(400).json({ error: { message: 'Invalid lesson id' } });
    }

    const includeChapter = req.query.includeChapter === 'true';

    // The chapter is always joined, even when the caller did not ask for it,
    // because the course's accessType rides on it. Without that the lesson
    // editor cannot tell whether ticking "free" needs isFreePreview — and a
    // panel that guesses will quietly open or close a lesson.
    //
    // A chapter hangs off a course directly or off a course type; both are in
    // use, so both paths are read and whichever answers wins.
    const lesson = await prisma.lesson.findUnique({
      where: { id: lessonId },
      select: {
        ...LESSON_SELECT,
        chapter: {
          select: {
            id: true,
            title: true,
            courseId: true,
            courseTypeId: true,
            course: { select: { id: true, title: true, accessType: true } },
            courseType: {
              select: { id: true, title: true, course: { select: { id: true, title: true, accessType: true } } },
            },
          },
        },
      },
    });

    if (!lesson) {
      return res.status(404).json({ error: { message: 'Lesson not found' } });
    }

    const { chapter, ...lessonRow } = lesson;
    const course = chapter?.course ?? chapter?.courseType?.course ?? null;

    const shaped = shapeLesson(lessonRow);

    // Flat, because the editor needs one answer and not two paths to walk.
    // Null only when a chapter hangs off neither — which should not happen,
    // and which the panel must read as "leave the preview flag alone" rather
    // than as "not premium".
    shaped.courseAccessType = course?.accessType ?? null;
    shaped.course = course;
    if (includeChapter) {
      shaped.chapter = {
        id: chapter.id, title: chapter.title,
        courseId: chapter.courseId, courseTypeId: chapter.courseTypeId,
      };
    }

    // A quiz lesson's screen needs to know how many questions the filter
    // actually matches — otherwise the admin has to guess whether the quiz is
    // servable. Only costs a count, and only when there is a quiz.
    if (shaped.quiz) {
      const availableQuestions = await prisma.question.count({
        where: questionPoolWhere(shaped.quiz),
      });
      shaped.quiz = {
        ...shaped.quiz,
        availableQuestions,
        servedQuestions: shaped.quiz.questionCount
          ? Math.min(shaped.quiz.questionCount, availableQuestions)
          : availableQuestions,
        isUnderfilled:
          shaped.quiz.questionCount != null && availableQuestions < shaped.quiz.questionCount,
      };
    }

    return res.status(200).json({ lesson: shaped });
  } catch (error) {
    console.error('Get lesson error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while fetching the lesson' } });
  }
}




async function getLessonsByChapter(req, res) {
  try {
    const chapterId = Number(req.params.chapterId);
    if (isNaN(chapterId)) {
      return res.status(400).json({ error: { message: 'Invalid chapter id' } });
    }

    const chapter = await prisma.chapter.findUnique({ where: { id: chapterId } });
    if (!chapter) {
      return res.status(404).json({ error: { message: 'Chapter not found' } });
    }

    const lessons = await prisma.lesson.findMany({
      where: { chapterId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
      select: LESSON_SELECT,
    });

    return res.status(200).json({ lessons: lessons.map(shapeLesson) });
  } catch (error) {
    console.error('Get lessons by chapter error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while fetching lessons' } });
  }
}

// PUT /api/lessons/:id
async function updateLesson(req, res) {
  try {
    const lessonId = Number(req.params.id);
    if (isNaN(lessonId)) {
      return res.status(400).json({ error: { message: 'Invalid lesson id' } });
    }

    const existing = await prisma.lesson.findUnique({
      where: { id: lessonId },
      include: {
        videos: {
          select: { id: true, videoUrl: true, videoPublicId: true, durationSeconds: true, accessType: true, status: true },
          orderBy: { displayOrder: 'asc' },
        },
      },
    });
    if (!existing) {
      return res.status(404).json({ error: { message: 'Lesson not found' } });
    }

    const {
      title, description, type, videoUrl, videoPublicId,
      thumbnailUrl, thumbnailPublicId,
      noteUrl, notePublicId, noteFileType,
      content, displayOrder, isFreePreview, accessType, status, videoSource,
    } = req.body;

    const data = {};

    if (title !== undefined) {
      if (typeof title !== 'string' || title.trim().length === 0) {
        return res.status(400).json({ error: { message: 'Title must be a non-empty string' } });
      }
      data.title = title.trim();
    }

    if (description !== undefined) {
      if (description !== null && typeof description !== 'string') {
        return res.status(400).json({ error: { message: 'Description must be a string' } });
      }
      data.description = description;
    }

    if (type !== undefined) {
      if (!VALID_LESSON_TYPES.includes(type)) {
        return res.status(400).json({ error: { message: `type must be one of: ${VALID_LESSON_TYPES.join(', ')}` } });
      }
      data.type = type;
    }

    if (accessType !== undefined) {
      if (!VALID_ACCESS_TYPES.includes(accessType)) {
        return res.status(400).json({ error: { message: "accessType must be 'free' or 'premium'" } });
      }
      data.accessType = accessType;
    }

    if (videoSource !== undefined) {
      if (!VALID_VIDEO_SOURCES.includes(videoSource)) {
        return res.status(400).json({ error: { message: "videoSource must be 'ai' or 'teacher'" } });
      }
      data.videoSource = videoSource;
    }

    if (status !== undefined) {
      if (!VALID_STATUSES.includes(status)) {
        return res.status(400).json({ error: { message: `status must be one of: ${VALID_STATUSES.join(', ')}` } });
      }
      data.status = status;
    }

    // Plans and accessType interact, so resolve them together against whatever
    // the lesson will look like *after* this update, not what it looks like now.
    const effectiveAccessType = accessType !== undefined ? accessType : existing.accessType;

    const selection = readPlanIds(req.body);
    if (selection.error) {
      return res.status(400).json({ error: { message: selection.error } });
    }

    let nextPlanIds = null; // null = leave the existing links untouched
    if (selection.provided) {
      const planError = await validatePlansForLesson(selection.ids, effectiveAccessType, existing.chapterId);
      if (planError) {
        return res.status(400).json({ error: { message: planError } });
      }
      nextPlanIds = selection.ids;
    } else if (effectiveAccessType !== 'premium') {
      // Demoted to free while still carrying plans — drop the now-meaningless links.
      nextPlanIds = [];
    }

    // The type after this update, for the `content` guard further down.
    const effectiveType = type !== undefined ? type : existing.type;

    const quizSelection = readQuizId(req.body);
    if (quizSelection.error) {
      return res.status(400).json({ error: { message: quizSelection.error } });
    }

    if (quizSelection.provided) {
      const quizError = await validateQuizForLesson(quizSelection.id, lessonId);
      if (quizError) {
        return res.status(400).json({ error: { message: quizError } });
      }
      data.quizId = quizSelection.id;
    }
    // No unlink-on-retype branch. A quiz is no longer exclusive to a
    // quiz-type lesson, so a lesson switching from quiz to video keeps it —
    // and, more to the point, a save that never mentions quizId must leave
    // the link alone. Only an explicit `"quizId": null` unlinks.

    if (nextPlanIds !== null) {
      // Replace wholesale: the client always sends the full selection, so a
      // diff would only be more code for the same result.
      data.lessonPlans = {
        deleteMany: {},
        create: nextPlanIds.map((id) => ({ planId: id })),
      };
    }

    // Cleanup old Cloudinary files when they're being replaced or removed
    if (notePublicId !== undefined && existing.notePublicId && existing.notePublicId !== notePublicId) {
      try {
        await cloudinary.uploader.destroy(existing.notePublicId, { resource_type: 'raw' });
      } catch (cleanupErr) {
        console.error('Failed to delete old note from Cloudinary:', cleanupErr);
      }
    }

    if (videoPublicId !== undefined && existing.videoPublicId && existing.videoPublicId !== videoPublicId) {
      try {
        await cloudinary.uploader.destroy(existing.videoPublicId, { resource_type: 'video' });
      } catch (cleanupErr) {
        console.error('Failed to delete old video from Cloudinary:', cleanupErr);
      }
    }

    if (thumbnailPublicId !== undefined && existing.thumbnailPublicId && existing.thumbnailPublicId !== thumbnailPublicId) {
      try {
        await cloudinary.uploader.destroy(existing.thumbnailPublicId, { resource_type: 'image' });
      } catch (cleanupErr) {
        console.error('Failed to delete old thumbnail from Cloudinary:', cleanupErr);
      }
    }

    const videoSelection = readVideos(req.body, new Map(existing.videos.map((v) => [v.videoUrl, v])));
    if (videoSelection.error) {
      return res.status(400).json({ error: { message: videoSelection.error } });
    }
    const effectiveStatus = status !== undefined ? status : existing.status;
    const wasPublished = existing.status === 'published';
    const statusChanged = effectiveStatus !== existing.status;
    if (videoSelection.provided) {
      // Replace the whole list. The panel always sends the list it is showing,
      // so a row the admin deleted is a row that is gone.
      const rows = videoStatusesFor(videoSelection.rows, effectiveStatus, wasPublished);
      data.videos = videoListWrite(rows, existing.videos);
      Object.assign(data, mirrorFirstVideo(rows));
    } else if (statusChanged && existing.videos.length > 0) {
      // A status change with no list in the body still has to carry the
      // videos with it — this is the save that drafts a lesson from its row.
      const rows = videoStatusesFor(existing.videos, effectiveStatus, wasPublished);
      data.videos = { updateMany: { where: {}, data: { status: rows[0].status } } };
      Object.assign(data, mirrorFirstVideo(rows));
    } else {
      if (videoUrl !== undefined) data.videoUrl = videoUrl;
      if (videoPublicId !== undefined) data.videoPublicId = videoPublicId;
    }
    if (thumbnailUrl !== undefined) data.thumbnailUrl = thumbnailUrl;
    if (thumbnailPublicId !== undefined) data.thumbnailPublicId = thumbnailPublicId;
    if (noteUrl !== undefined) data.noteUrl = noteUrl;
    if (notePublicId !== undefined) data.notePublicId = notePublicId;
    if (noteFileType !== undefined) data.noteFileType = noteFileType;
    // `content` is kept in the schema for older rows, but a quiz lesson's
    // questions live on its Quiz, so stop writing content for that type.
    if (content !== undefined && effectiveType !== 'quiz') data.content = content;
    if (displayOrder !== undefined) data.displayOrder = Number(displayOrder);
    if (isFreePreview !== undefined) data.isFreePreview = Boolean(isFreePreview);

    const lesson = await prisma.lesson.update({
      where: { id: lessonId },
      data,
      select: LESSON_SELECT,
    });

    announceLesson(lesson, existing.status, req.body);

    return res.status(200).json({ lesson: shapeLesson(lesson) });
  } catch (error) {
    console.error('Update lesson error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while updating the lesson' } });
  }
}

// DELETE /api/lessons/:id
async function deleteLesson(req, res) {
  try {
    const lessonId = Number(req.params.id);
    if (isNaN(lessonId)) {
      return res.status(400).json({ error: { message: 'Invalid lesson id' } });
    }

    const existing = await prisma.lesson.findUnique({ where: { id: lessonId } });
    if (!existing) {
      return res.status(404).json({ error: { message: 'Lesson not found' } });
    }

    if (existing.notePublicId) {
      try {
        await cloudinary.uploader.destroy(existing.notePublicId, { resource_type: 'raw' });
      } catch (err) {
        console.error('Failed to delete note from Cloudinary:', err);
      }
    }

    if (existing.videoPublicId) {
      try {
        await cloudinary.uploader.destroy(existing.videoPublicId, { resource_type: 'video' });
      } catch (err) {
        console.error('Failed to delete video from Cloudinary:', err);
      }
    }

    if (existing.thumbnailPublicId) {
      try {
        await cloudinary.uploader.destroy(existing.thumbnailPublicId, { resource_type: 'image' });
      } catch (err) {
        console.error('Failed to delete thumbnail from Cloudinary:', err);
      }
    }

    await prisma.lesson.delete({ where: { id: lessonId } });

    return res.status(200).json({ message: 'Lesson deleted successfully', lessonId });
  } catch (error) {
    console.error('Delete lesson error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while deleting the lesson' } });
  }
}



// GET /api/lessons/:id/plans
// Everything the admin panel's plan picker needs in one call: the plans that
// belong to this lesson's course, and which ones are currently attached.
// Inactive plans are still listed, flagged, so an already-attached plan that
// was later deactivated doesn't silently vanish from the picker.
async function getLessonPlans(req, res) {
  try {
    const lessonId = Number(req.params.id);
    if (!Number.isInteger(lessonId)) {
      return res.status(400).json({ error: { message: 'Invalid lesson id' } });
    }

    const lesson = await prisma.lesson.findUnique({
      where: { id: lessonId },
      select: {
        id: true,
        chapterId: true,
        accessType: true,
        lessonPlans: { select: { planId: true } },
      },
    });
    if (!lesson) {
      return res.status(404).json({ error: { message: 'Lesson not found' } });
    }

    const courseId = await resolveCourseIdForChapter(lesson.chapterId);
    if (courseId === null) {
      return res.status(409).json({
        error: { message: "This lesson's chapter is not linked to a course or course type" },
      });
    }

    const plans = await prisma.plan.findMany({
      where: { courseId },
      orderBy: { price: 'asc' },
      select: { id: true, title: true, description: true, price: true, durationDays: true, isActive: true },
    });

    return res.status(200).json({
      lessonId: lesson.id,
      courseId,
      accessType: lesson.accessType,
      planSelectable: lesson.accessType === 'premium', // show the picker only when true
      selectedPlanIds: lesson.lessonPlans.map((lp) => lp.planId),
      // Legacy single-plan field, kept for older clients.
      selectedPlanId: lesson.lessonPlans.length ? lesson.lessonPlans[0].planId : null,
      plans,
    });
  } catch (error) {
    console.error('Get lesson plans error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while fetching plans for this lesson' } });
  }
}

async function reorderLessons(req, res) {
  try {
    const chapterId = Number(req.params.chapterId);
    if (isNaN(chapterId)) {
      return res.status(400).json({ error: { message: 'Invalid chapter id' } });
    }

    const { lessonIds } = req.body;
    if (!Array.isArray(lessonIds) || lessonIds.length === 0) {
      return res.status(400).json({ error: { message: 'lessonIds must be a non-empty array' } });
    }

    const ids = lessonIds.map(Number);
    if (ids.some((id) => !Number.isInteger(id))) {
      return res.status(400).json({ error: { message: 'lessonIds must contain integers' } });
    }

    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: { message: 'lessonIds contains duplicates' } });
    }


    
    const owned = await prisma.lesson.findMany({
      where: { chapterId },
      select: { id: true },
    });
    const ownedIds = new Set(owned.map((l) => l.id));

    const strays = ids.filter((id) => !ownedIds.has(id));
    if (strays.length > 0) {
      return res.status(400).json({
        error: { message: `These lessons do not belong to chapter ${chapterId}: ${strays.join(', ')}` },
      });
    }

    await prisma.$transaction(
      ids.map((id, index) =>
        prisma.lesson.update({ where: { id }, data: { displayOrder: index } })
      )
    );

    const lessons = await prisma.lesson.findMany({
      where: { chapterId },
      orderBy: [{ displayOrder: 'asc' }, { createdAt: 'asc' }],
      select: LESSON_SELECT,
    });

    return res.status(200).json({ lessons: lessons.map(shapeLesson) });
  } catch (error) {
    console.error('Reorder lessons error:', error);
    return res.status(500).json({ error: { message: 'Something went wrong while reordering lessons' } });
  }
}

module.exports = {
  listLessons,
  createLesson,
  getLesson,
  getLessonsByChapter,
  updateLesson,
  deleteLesson,
  reorderLessons,
  getLessonPlans,
  // Exported for lessonVideos.test.js.
  readVideos,
  videoStatusesFor,
  videoListWrite,
  mirrorFirstVideo,
};