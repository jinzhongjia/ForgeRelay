import { describe, expect, it } from "vitest";
import {
  CONTRIBUTOR_ASSOCIATIONS,
  MEMBER_ASSOCIATIONS,
  actorAssociation,
  reportsAuthorAssociation,
} from "./author-association";

describe("association groups", () => {
  it("member associations are OWNER/MEMBER/COLLABORATOR", () => {
    expect(MEMBER_ASSOCIATIONS).toEqual(["OWNER", "MEMBER", "COLLABORATOR"]);
  });

  it("contributor associations add CONTRIBUTOR", () => {
    expect(CONTRIBUTOR_ASSOCIATIONS).toEqual(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);
  });
});

describe("reportsAuthorAssociation", () => {
  it("is true for github semantic/source events except push", () => {
    expect(reportsAuthorAssociation("github.issue_comment_created")).toBe(true);
    expect(reportsAuthorAssociation("github.issues")).toBe(true);
    expect(reportsAuthorAssociation("github.push")).toBe(false);
    expect(reportsAuthorAssociation("schedule.tick")).toBe(false);
  });
});

describe("actorAssociation", () => {
  it("returns the association when the actor authored the object", () => {
    expect(
      actorAssociation("maintainer", {
        user: { login: "maintainer" },
        author_association: "MEMBER",
      }),
    ).toBe("MEMBER");
  });

  it("returns undefined when someone else acts on the object", () => {
    expect(
      actorAssociation("maintainer", {
        user: { login: "reporter" },
        author_association: "OWNER",
      }),
    ).toBeUndefined();
  });

  it("returns undefined for an unknown association or a missing actor/object", () => {
    expect(
      actorAssociation("maintainer", {
        user: { login: "maintainer" },
        author_association: "ADMIN",
      }),
    ).toBeUndefined();
    expect(actorAssociation("", { user: { login: "" }, author_association: "OWNER" })).toBe(
      undefined,
    );
    expect(actorAssociation("maintainer", undefined)).toBeUndefined();
  });
});
