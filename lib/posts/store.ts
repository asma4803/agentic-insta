import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import { randomUUID } from "crypto";

import { markImagesPosted, syncPostLocks } from "@/lib/library/images";
import { applyEdits, sameContent, validatePostEdits } from "@/lib/posts/edits";
import { AgentError, type PostDraft, type PostStatus, type StoredPost } from "@/types/agent";

interface PostFile {
  posts: StoredPost[];
}

const DATA_PATH = path.join(process.cwd(), "data", "posts.json");

let queue: Promise<unknown> = Promise.resolve();

function withLock<T>(fn: () => T): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function readPosts(): StoredPost[] {
  try {
    const parsed = JSON.parse(readFileSync(DATA_PATH, "utf8")) as PostFile;
    if (!parsed || !Array.isArray(parsed.posts)) {
      throw new AgentError("data/posts.json is not a list of posts.", 500);
    }
    return parsed.posts;
  } catch (error) {
    if (error instanceof AgentError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw new AgentError("The saved posts could not be read.", 500);
  }
}

function writePosts(posts: StoredPost[]) {
  const directory = path.dirname(DATA_PATH);
  mkdirSync(directory, { recursive: true });
  const temporary = `${DATA_PATH}.tmp`;
  writeFileSync(temporary, JSON.stringify({ posts }, null, 2));
  renameSync(temporary, DATA_PATH);
}

function cloneDraft(draft: PostDraft): PostDraft {
  return {
    ...draft,
    hashtags: [...draft.hashtags],
    slides: draft.slides.map((slide) => ({ ...slide })),
    issues: [...draft.issues],
    trace: draft.trace.map((step) => ({ ...step })),
  };
}

function imageIdsOf(draft: PostDraft): string[] {
  return draft.slides.map((slide) => slide.imageId);
}

function requirePost(posts: StoredPost[], id: string): StoredPost {
  const post = posts.find((item) => item.id === id);
  if (!post) {
    throw new AgentError("That draft is no longer saved.", 404);
  }
  return post;
}

function clearPublication(post: StoredPost) {
  delete post.approvedAt;
  delete post.approvedSnapshot;
  delete post.publishedAt;
  delete post.instagramMediaId;
  delete post.permalink;
  delete post.error;
}

export function createPost(draft: PostDraft): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const now = new Date().toISOString();
    const post: StoredPost = {
      id: randomUUID(),
      createdAt: now,
      updatedAt: now,
      status: "draft",
      draft: cloneDraft(draft),
    };
    // Claim the photos first: this fails if another draft already holds one.
    syncPostLocks(post.id, imageIdsOf(draft));
    posts.push(post);
    try {
      writePosts(posts);
    } catch (error) {
      syncPostLocks(post.id, []);
      throw error;
    }
    return post;
  });
}

export function getPost(id: string): Promise<StoredPost | null> {
  return withLock(() => readPosts().find((post) => post.id === id) ?? null);
}

export function updatePost(id: string, raw: unknown): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    if (post.status === "publishing" || post.status === "published") {
      throw new AgentError("This post can no longer be edited.", 409);
    }

    const next = applyEdits(post.draft, validatePostEdits(post.draft, raw));
    if (sameContent(post.draft, next)) {
      return post;
    }

    // Edits can drop a slide; give that photo back to the library.
    syncPostLocks(post.id, imageIdsOf(next));
    post.draft = next;
    post.status = "draft";
    clearPublication(post);
    post.updatedAt = new Date().toISOString();
    writePosts(posts);
    return post;
  });
}

/** Remove a post that has not gone to Instagram and give its photos back to the library. */
export function deletePost(id: string): Promise<void> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    if (post.status === "publishing" || post.status === "published") {
      throw new AgentError("A post that is publishing or published cannot be discarded.", 409);
    }
    syncPostLocks(post.id, []);
    writePosts(posts.filter((item) => item.id !== id));
  });
}

export function approvePost(id: string): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    if (post.status === "publishing" || post.status === "published") {
      throw new AgentError("This post can no longer be approved.", 409);
    }

    const now = new Date().toISOString();
    post.status = "approved";
    post.approvedAt = now;
    post.approvedSnapshot = cloneDraft(post.draft);
    delete post.error;
    post.updatedAt = now;
    writePosts(posts);
    return post;
  });
}

export function markPublishing(id: string): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    if (post.status !== "approved" || !post.approvedSnapshot) {
      throw new AgentError("Approve the draft before publishing it.", 409);
    }
    post.status = "publishing";
    delete post.error;
    post.updatedAt = new Date().toISOString();
    writePosts(posts);
    return post;
  });
}

export function markPublished(
  id: string,
  result: { instagramMediaId: string; permalink?: string },
): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    const now = new Date().toISOString();
    post.status = "published";
    post.instagramMediaId = result.instagramMediaId;
    if (result.permalink) post.permalink = result.permalink;
    else delete post.permalink;
    delete post.error;
    post.publishedAt = now;
    post.updatedAt = now;
    writePosts(posts);
    markImagesPosted(imageIdsOf(post.approvedSnapshot ?? post.draft));
    return post;
  });
}

export function markFailed(id: string, message: string): Promise<StoredPost> {
  return withLock(() => {
    const posts = readPosts();
    const post = requirePost(posts, id);
    if (post.status === "published") return post;
    post.status = "failed" satisfies PostStatus;
    post.error = message;
    post.updatedAt = new Date().toISOString();
    writePosts(posts);
    return post;
  });
}
