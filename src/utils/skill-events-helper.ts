import crypto, { BinaryToTextEncoding } from 'crypto';
import { Prisma } from '@prisma/client';
import { SkillEventTopic, SkillEventTypes, envConfig } from '../config';

/**
 * Event type names (and the engagement_assignment type, whose source type is 'engagement')
 * that count as a "win" in the user_skill_win_summary table.
 * Must stay in sync with the win logic in reports-api member-search.
 */
const WIN_SKILL_EVENT_TYPE_NAMES = new Set([
    SkillEventTypes.challengeWin,
    SkillEventTypes.challenge2ndPlace,
    SkillEventTypes.challenge3rdPlace,
    'gig_completion',
    SkillEventTypes.engagementAssignment, // engagement source type = win
]);
import { ConflictError } from './errors';
import { buildQualifiedTable } from './db-query.helpers';
import { find, get, toNumber, uniqBy } from 'lodash';
import { ensureChallengeExists } from './challenge-db-helper';
import { ensureMemberExists } from './member-db-helper';
import { ChallengeWinnerDto, SkillEventPayloadEngagementMemberAssigned, UserSkillDto } from '../dto';
import { PrismaService } from '../prisma/prisma.service';

type SkillEventTypeRecord = { id: string; name: string };
type PrismaSkillEventsClient = Prisma.TransactionClient | PrismaService;

let localSkillEventTypes: Promise<SkillEventTypeRecord[]>;
export const REVIEWER_TYPE_KEY = 'reviewer';
export const COPILOT_TYPE_KEY = 'copilot';
export const FINISHER_TYPE_KEY = 'finisher';

/**
 * Create a hash string for the passed in data
 */
export const hashData = (data: any, digest: BinaryToTextEncoding = 'base64', secret = envConfig.HASHING_SECRET) =>
    crypto.createHmac('sha1', secret).update(JSON.stringify(data)).digest(digest);

function eventData(topic: string, payload: unknown) {
    return { topic, payload: payload as Prisma.InputJsonValue, payloadHash: hashData(payload), createdAt: new Date() };
}

/**
 * Ensures event was not processed already based on the passed payload
 * If event was not processed already, create and return an event db entry
 * If event was processed already, throws a conflict error
 * @param topic
 * @param payload
 * @returns
 */
export async function createAndEnsureEventNotProcessedAlready(
    topic: string,
    payload: any,
    client: PrismaSkillEventsClient,
) {
    try {
        return await client.event.create({ data: eventData(topic, payload) });
    } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw new ConflictError('Event has already been processed!');
        }
        throw error;
    }
}

/**
 * Older engagement handlers committed the event before awarding skills. Reuse
 * its ID on replay if no awards committed. The upsert locks the event until the
 * award transaction finishes, serializing concurrent deliveries of the payload.
 */
export async function getEngagementEventForAward(
    payload: SkillEventPayloadEngagementMemberAssigned,
    tx: Prisma.TransactionClient,
) {
    const data = eventData(SkillEventTopic.engagementMemberAssigned, payload);
    const event = await tx.event.upsert({
        where: { payloadHash: data.payloadHash },
        create: data,
        update: { payloadHash: data.payloadHash },
        select: { id: true, topic: true },
    });
    const award = await tx.skillEvent.findFirst({ where: { eventId: event.id }, select: { id: true } });
    if (event.topic !== data.topic || award) {
        throw new ConflictError('Event has already been processed!');
    }
    return event;
}

/**
 * Checks the payload id (which is a challenge.id) to make sure the linked challenge exists in Postgres
 */
export async function ensurePayloadChallengeExists(id: string) {
    await ensureChallengeExists(id);
}

/**
 * Ensures all provided member ids exist in the member database
 */
export async function ensureMembersExist(memberIds: Array<number | string>) {
    if (memberIds.length === 0) {
        return;
    }

    await Promise.all(memberIds.map((memberId) => ensureMemberExists(memberId)));
}

export async function ensurePayloadWinnersAreValidUsers(winners: { userId: number }[]) {
    await ensureMembersExist(winners.map((winner) => winner.userId));
}

/**
 * Fetch all SkillEventTypes and cache locally
 */
export async function fetchAllSkillEventTypes(client: PrismaSkillEventsClient, freshFetch = false) {
    if (localSkillEventTypes && !freshFetch) {
        return localSkillEventTypes;
    }

    return (localSkillEventTypes = client.skillEventType.findMany({
        select: { id: true, name: true },
    }));
}

/**
 * Get a map of SkillEventTypes based on:
 * - all possible places a user can receive if they win a challenge
 * - if they're reviewers or not
 */
async function getSkillEventTypesMapForClient(client: PrismaSkillEventsClient) {
    const allSkillEventTypes = await fetchAllSkillEventTypes(client, false);

    return buildSkillEventTypesMap(allSkillEventTypes);
}

function buildSkillEventTypesMap(allSkillEventTypes: SkillEventTypeRecord[]) {

    return {
        // reviewer type
        [REVIEWER_TYPE_KEY]: find(allSkillEventTypes, { name: SkillEventTypes.challengeReview }),
        // copilot type
        [COPILOT_TYPE_KEY]: find(allSkillEventTypes, { name: SkillEventTypes.challengeCopilot }),
        // finisher type
        [FINISHER_TYPE_KEY]: find(allSkillEventTypes, { name: SkillEventTypes.challengeFinisher }),
        // winners placements types
        '1': find(allSkillEventTypes, { name: SkillEventTypes.challengeWin }),
        '2': find(allSkillEventTypes, { name: SkillEventTypes.challenge2ndPlace }),
        '3': find(allSkillEventTypes, { name: SkillEventTypes.challenge3rdPlace }),
        // tca
        [SkillEventTypes.tcaCertCompleted]: find(allSkillEventTypes, { name: SkillEventTypes.tcaCertCompleted }),
        [SkillEventTypes.tcaCourseCompleted]: find(allSkillEventTypes, { name: SkillEventTypes.tcaCourseCompleted }),
        // engagement
        [SkillEventTypes.engagementAssignment]: find(allSkillEventTypes, { name: SkillEventTypes.engagementAssignment }),
        // fallback type
        default: find(allSkillEventTypes, { name: SkillEventTypes.challengeFinisher }),
    };
}

/**
 * Get the SkillEventType based on the placement a user received on a challenge
 * If placement is different than [1,2,3], then check if user is a reviewer,
 * then we return the "challenge finisher" type as a fallback
 */
export function getSkillEventType(
    eventTypesMap: { [key: string]: SkillEventTypeRecord | undefined },
    eventTypeSelector: number | string,
) {
    return get(eventTypesMap, `[${eventTypeSelector}]`, eventTypesMap.default) as SkillEventTypeRecord;
}

/**
 * Removes duplicate skill event recipients for a challenge completed event.
 * A member can show up more than once, e.g. with several passing submissions or several reviewer roles.
 * `skill_event` is unique per (skill, skill event type, source, user), so a duplicate entry
 * would fail the whole transaction and nobody (winners, finishers, reviewers, copilots) would get the skills.
 * Entries are compared on the user id and the same placement/type selector used by `createSkillEventsForUser`.
 *
 * @param users - the winners, reviewers, copilots and finishers collected for the challenge
 * @returns the users list with only the first entry kept for each (userId, placement/type) pair
 */
export function dedupeSkillEventUsers<T extends { userId?: number | string; placement?: number; type?: string }>(
    users: T[],
): T[] {
    return uniqBy(users, (user) => `${toNumber(user.userId)}:${user.placement ?? user.type ?? ''}`);
}

/**
 * Creates the SkillEvents specific to each earned skill for a user
 *
 * @param user - the winner that's earning the skills
 * @param payloadSkills - The skills from the event payload
 * @param eventId - The event id that triggered the skill event
 * @param sourceId - The event source id that the user won/completed
 * @param sourceTypeId - The event specific SourceType's id
 * @param tx - The context transaction that this update is taking place into
 * @param skillEventType - The skill event type name to use for the skill event
 * @returns Promise<SkillEvent[]>
 */
export async function createSkillEventsForUser(
    user: Partial<ChallengeWinnerDto & { type: string }>,
    payloadSkills: UserSkillDto[],
    eventId: string,
    sourceId: string,
    sourceTypeId: string,
    tx: Prisma.TransactionClient,
    skillEventType?: SkillEventTypes,
) {
    const eventTypesMap = await getSkillEventTypesMapForClient(tx);
    const now = new Date();
    const resolvedEventType = getSkillEventType(eventTypesMap, skillEventType ?? user.placement ?? user.type ?? '');
    const isWin = WIN_SKILL_EVENT_TYPE_NAMES.has(resolvedEventType.name);
    const userId = toNumber(user.userId);

    const skillEvents = payloadSkills.map((skill) => ({
        eventId,
        userId,
        skillId: skill.id,
        sourceId,
        sourceTypeId,
        skillEventTypeId: resolvedEventType.id,
        createdAt: now,
    }));

    await tx.skillEvent.createMany({
        data: skillEvents,
    });

    // Update the pre-computed win/submission summary used by reports-api member search.
    // event_type_counts is a JSONB map {event_type_name: count} — no code changes
    // needed when new SkillEventTypes values are added to the enum.
    const eventTypeName = resolvedEventType.name;
    const winsIncr      = isWin ? 1 : 0;
    const newCounts     = JSON.stringify({ [eventTypeName]: 1 });

    const summaryTable = Prisma.raw(buildQualifiedTable(envConfig.DB_SCHEMA || 'public', 'user_skill_win_summary'));
    for (const skill of payloadSkills) {
        await tx.$executeRaw`
            INSERT INTO ${summaryTable} AS summary (user_id, skill_id, wins, submitted, event_type_counts, updated_at)
            VALUES (${userId}, ${skill.id}::uuid, ${winsIncr}, 1, ${newCounts}::jsonb, NOW())
            ON CONFLICT (user_id, skill_id) DO UPDATE
            SET wins              = summary.wins      + EXCLUDED.wins,
                submitted         = summary.submitted + 1,
                event_type_counts = jsonb_set(
                                      summary.event_type_counts,
                                      ARRAY[${eventTypeName}],
                                      to_jsonb(
                                        COALESCE((summary.event_type_counts->>${eventTypeName})::integer, 0) + 1
                                      )
                                    ),
                updated_at        = NOW()`;
    }
}
