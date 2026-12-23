import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { BlockAssembler, LlmAdapter, LlmError, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm';
import { catalogueFromModels, offeredEffort, cliModelId, contextWindowFor, inputModalitiesFor, reasoningFor } from "./models.js";
import { createToolServer } from "./tools.js";
import { BridgeSession, SessionStore } from "./session.js";
import { ResumeMiss, answeredCalls, cleanResult, describePlan, fingerprintOf, fresh, initSession, isResumeMiss, planFor, replayedUuid, seenOf, } from "./continuity.js";
import { OUT_OF_EXTRA_USAGE_MESSAGE, classifyRateLimit, decide, isOutOfExtraUsage, resetOf, windowModelOf, } from "./billing.js";
import { errorResultOf } from "./failure.js";
import { NO_IMAGES, imageBlocksOf, imagePricing, joinLines, joinParts, mcpContentOf, renderImages, requestTargetFor, } from "./images.js";
const CHILD_ENV = {
    ENABLE_CLAUDEAI_MCP_SERVERS: '0',
    DISABLE_AUTO_COMPACT: '1',
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1',
};
const holdModelPrompt = () => ({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => { }) }),
});
const AUTH_REDIRECTS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
];
const childEnv = () => {
    const env = { ...process.env, ...CHILD_ENV };
    for (const name of AUTH_REDIRECTS)
        delete env[name];
    return env;
};
const CLAUDE_MD_EXCLUDES = ['**/CLAUDE.md', '**/.claude/rules/**'];
const textOf = (content) => content
    .filter((block) => block.type === 'text')
    .map(block => block.text)
    .join('\n');
const PROMPT_ELEMENTS = [
    'dsh_instructions', 'conversation', 'user', 'assistant', 'tool_call', 'tool_result', 'omitted', 'dsh_note',
];
const PROMPT_TAG_OPENER = new RegExp(`<(?=\\s*(?:/\\s*)?(?:${PROMPT_ELEMENTS.join('|')})(?![\\w-]))`, 'gi');
const inText = (text) => text.replace(PROMPT_TAG_OPENER, '&lt;');
const ATTRIBUTE_ESCAPES = { '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' };
const inAttribute = (value) => value.replace(/[&"<>]/g, char => ATTRIBUTE_ESCAPES[char]);
const omittedMarker = (block) => `<omitted type="${inAttribute(block.type)}"/>`;
const linesOf = (content, escape, other, images) => {
    const lines = [];
    let run = [];
    const endRun = () => {
        if (run.length > 0)
            lines.push(escape(run.join('\n')));
        run = [];
    };
    for (const block of content) {
        if (block.type === 'text') {
            if (block.text !== '')
                run.push(block.text);
            continue;
        }
        if (block.type === 'reasoning')
            continue;
        endRun();
        const rendered = images.get(block);
        if (rendered === undefined)
            lines.push(other(block));
        else if (rendered.image === undefined)
            lines.push(escape(rendered.text));
        else
            lines.push(escape(rendered.text), rendered.image);
    }
    endRun();
    return lines;
};
const asWritten = (text) => text;
const toolOutputOf = (content, escape, images) => {
    const lines = linesOf(content, escape, omittedMarker, images);
    return lines.length > 0 ? lines : ['(no output)'];
};
const PROMPT_NOTE = [
    '<dsh_note>',
    'Respond as the assistant to the user\'s latest request; entries that only add context, such as the time or '
        + 'runtime details, are not requests. tool_call and tool_result entries record tools already run; '
        + 'to use a tool, call it through the tool interface instead of writing them.',
    '</dsh_note>',
].join('\n');
const wrapped = (open, body, close) => joinParts([[open], body, [close]], '\n');
const bodyEntry = (element, content, images) => {
    const body = linesOf(content, inText, block => block.type === 'tool-call'
        ? `<tool_call id="${inAttribute(String(block.id))}" name="${inAttribute(block.name)}">${inText(block.arguments)}</tool_call>`
        : omittedMarker(block), images);
    return body.length > 0 ? { role: element, parts: wrapped(`<${element}>`, joinLines(body), `</${element}>`) } : undefined;
};
const assistantEntries = (chunks) => {
    const assembler = new BlockAssembler();
    for (const chunk of chunks)
        assembler.push(chunk);
    const entry = bodyEntry('assistant', assembler.blocks(), NO_IMAGES);
    return entry === undefined ? [] : [entry];
};
const toolEntry = (message, images) => {
    const status = message.isError === true ? 'error' : 'ok';
    const id = String(message.toolCallId);
    return {
        role: 'tool',
        id,
        parts: wrapped(`<tool_result id="${inAttribute(id)}" status="${status}">`, joinLines(toolOutputOf(message.content, inText, images)), '</tool_result>'),
        result: {
            content: mcpContentOf(joinLines(toolOutputOf(message.content, asWritten, images))),
            ...(message.isError === true ? { isError: true } : {}),
        },
    };
};
const splitMessages = (messages, images) => {
    const instructions = [];
    const entries = [];
    for (const message of messages) {
        if (message.role === 'developer')
            continue;
        if (message.role === 'system') {
            const text = textOf(message.content);
            if (text)
                instructions.push(text);
            continue;
        }
        if (message.role === 'tool') {
            entries.push(toolEntry(message, images));
            continue;
        }
        const entry = bodyEntry(message.role === 'assistant' ? 'assistant' : 'user', message.content, images);
        if (entry !== undefined)
            entries.push(entry);
    }
    return { instructions, entries };
};
const freshPrompt = ({ instructions, entries }) => {
    const groups = [];
    if (instructions.length > 0)
        groups.push([`<dsh_instructions>\n${inText(instructions.join('\n\n'))}\n</dsh_instructions>`]);
    groups.push(wrapped('<conversation>', joinParts(entries.map(entry => entry.parts), '\n'), '</conversation>'), [PROMPT_NOTE]);
    return joinParts(groups, '\n\n');
};
const inputBlock = (part) => typeof part === 'string'
    ? { type: 'text', text: part }
    : { type: 'image', source: { type: 'base64', media_type: part.mediaType, data: part.data } };
const inputMessage = (groups, uuid) => ({
    type: 'user',
    message: { role: 'user', content: groups.flat().map(inputBlock) },
    parent_tool_use_id: null,
    uuid,
    priority: 'next',
});
const standalonePrompt = (session, parts) => {
    const [only] = parts;
    if (parts.length === 1 && typeof only === 'string')
        return only;
    session.input.write(inputMessage([parts], randomUUID()));
    return session.input;
};
const usageFrom = (raw) => {
    const n = (key) => (typeof raw?.[key] === 'number' ? raw[key] : 0);
    const input = n('input_tokens');
    const output = n('output_tokens');
    const cacheRead = n('cache_read_input_tokens');
    const cacheWrite = n('cache_creation_input_tokens');
    return {
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
    };
};
const IGNORE = { kind: 'ignore' };
const READ = { kind: 'read' };
const refusalOf = (message, allowExtraUsage) => {
    if (message['type'] === 'rate_limit_event') {
        const info = message['rate_limit_info'];
        const resetMs = resetOf(info);
        const verdict = decide(classifyRateLimit(info), allowExtraUsage, resetMs);
        return verdict.stop
            ? { error: new LlmError(verdict.message, verdict.code), hold: { refusal: verdict.refusal, resetMs, family: windowModelOf(info) } }
            : undefined;
    }
    if (isOutOfExtraUsage(message))
        return { error: new LlmError(OUT_OF_EXTRA_USAGE_MESSAGE, QUOTA_EXCEEDED_CODE) };
    const failure = errorResultOf(message);
    return failure === undefined
        ? undefined
        : { error: new LlmError(failure.message, failure.code, failure.status === undefined ? undefined : { status: failure.status }) };
};
const judge = (message, allowExtraUsage) => {
    if (typeof message !== 'object' || message === null)
        return READ;
    const record = message;
    const refusal = refusalOf(record, allowExtraUsage);
    if (refusal !== undefined)
        return { kind: 'refuse', refusal };
    return record['type'] === 'stream_event' ? READ : IGNORE;
};
const closedStream = () => new LlmError('the CLI query was already closed', 'STREAM_CLOSED');
const TOOL_USE_FIELD_CONSEQUENCE = {
    id: 'its call cannot be paired with a result',
    name: 'the host cannot tell which tool to run',
};
const toolUseField = (block, field) => {
    const value = block[field];
    if (typeof value === 'string' && value !== '')
        return value;
    throw new LlmError(`Claude Code streamed a tool_use block without a usable ${field}, so ${TOOL_USE_FIELD_CONSEQUENCE[field]}.`, 'MALFORMED_RESPONSE');
};
const effortFor = (options, requested, models) => {
    const effort = offeredEffort(models.find(entry => entry.id === options.model), requested);
    if (effort !== undefined)
        return effort;
    throw new LlmError(`provider "${options.provider}" model "${options.model}" does not support reasoning effort "${requested}"`, 'UNSUPPORTED_REASONING_EFFORT');
};
export class ClaudeBridgeAdapter extends LlmAdapter {
    sessions = new SessionStore();
    records = new Map();
    catalogue;
    models;
    hold;
    config;
    log;
    attachments;
    constructor(config, log, attachments = () => undefined) {
        super();
        this.config = config;
        this.log = log;
        this.attachments = attachments;
    }
    async dispose() {
        await this.sessions.closeAll();
        this.records.clear();
    }
    providerInfo(provider) {
        return { id: provider, name: 'Claude (subscription, via Claude Code)' };
    }
    loadModels() {
        if (this.catalogue !== undefined)
            return Promise.resolve(this.catalogue);
        if (this.models !== undefined)
            return this.models;
        const loading = this.fetchModels()
            .then(models => {
            this.catalogue = models;
            return models;
        })
            .catch((error) => {
            this.models = undefined;
            throw error;
        });
        this.models = loading;
        return loading;
    }
    async fetchModels() {
        const controller = new AbortController();
        const sdk = query({
            prompt: holdModelPrompt(),
            options: {
                abortController: controller,
                cwd: this.config.cwd ?? process.cwd(),
                env: childEnv(),
                tools: [],
                permissionMode: 'bypassPermissions',
                settingSources: [],
                ...(this.config.pathToClaudeCodeExecutable === undefined
                    ? {}
                    : { pathToClaudeCodeExecutable: this.config.pathToClaudeCodeExecutable }),
            },
        });
        try {
            return catalogueFromModels(await sdk.supportedModels());
        }
        finally {
            controller.abort();
        }
    }
    async listModels(provider) {
        const models = await this.loadModels();
        return models.map(model => ({
            provider,
            id: model.id,
            name: model.name,
            inputModalities: inputModalitiesFor(model),
        }));
    }
    async resolveModel(provider, model) {
        const known = (await this.loadModels()).find(entry => entry.id === model);
        return {
            provider,
            id: model,
            name: known?.name ?? model,
            context: { contextWindow: contextWindowFor(model, this.config.longContext === true) },
            reasoning: reasoningFor(known),
            inputModalities: inputModalitiesFor(known),
        };
    }
    imageRequestPricing(_provider, model) {
        return imagePricing(model);
    }
    imageRequestTarget(_provider, model, image) {
        return requestTargetFor(model, image);
    }
    async prepareCall(provider, model, _signal) {
        return {
            model: await this.resolveModel(provider, model),
            stream: options => this.stream(options),
        };
    }
    async *stream(options) {
        const wanted = imageBlocksOf(options.messages);
        const images = wanted.length === 0 ? NO_IMAGES : await this.readImages(wanted, options);
        yield* this.serve(options, images, false);
    }
    readImages(wanted, options) {
        options.signal?.throwIfAborted();
        return renderImages(wanted, options.model, this.attachments(), options.signal);
    }
    async *serve(options, images, afterMiss) {
        options.signal?.throwIfAborted();
        const key = String(options.sessionId ?? 'default');
        const tools = options.purpose === undefined ? options.tools ?? [] : [];
        const conversation = splitMessages(options.messages, images);
        let effort;
        if (options.reasoningEffort !== undefined) {
            const models = this.catalogue ?? await this.loadModels();
            options.signal?.throwIfAborted();
            effort = effortFor(options, options.reasoningEffort, models);
        }
        if (tools.length === 0) {
            const { session } = await this.begin(key, options, tools, conversation, effort, undefined);
            yield* this.consume(key, session, options);
            return;
        }
        const fingerprint = fingerprintOf({
            model: cliModelId(options.model, this.config.longContext === true),
            effort,
            cwd: this.config.cwd ?? process.cwd(),
            instructions: conversation.instructions,
            system: options.system,
            tools,
        });
        const plan = afterMiss ? fresh('miss-fallback') : planFor(this.records.get(key), fingerprint, conversation.entries);
        this.log?.(describePlan(plan, key));
        if (plan.mode === 'deliver') {
            const { record } = plan;
            record.query.unwatchCancel();
            this.send(record, plan);
            yield* this.consume(key, record.query, options, { record, resumed: false });
            return;
        }
        const claim = this.sessions.claim(key);
        const existing = this.sessions.get(key);
        this.records.delete(key);
        if (existing !== undefined)
            await this.sessions.drop(key, existing);
        const closing = this.sessions.pendingClose(key);
        if (closing !== undefined)
            await closing;
        if (!this.sessions.redeem(key, claim))
            throw closedStream();
        try {
            const { session, turn } = await this.begin(key, options, tools, conversation, effort, { plan, fingerprint });
            yield* this.consume(key, session, options, turn);
            return;
        }
        catch (error) {
            if (!(error instanceof ResumeMiss))
                throw error;
        }
        yield* this.serve(options, images, true);
    }
    send(record, plan) {
        const { query: session } = record;
        if (plan.users.length > 0) {
            const uuid = randomUUID();
            record.awaitAck.set(uuid, plan.users);
            session.input.write(inputMessage(plan.users.map(entry => entry.parts), uuid));
        }
        for (const entry of plan.results)
            session.deliver(entry.id, entry.result);
        record.seen.push(...seenOf(plan.results));
        record.sentCalls = plan.results.map(entry => entry.id);
        record.state = { kind: 'running' };
    }
    async begin(key, options, tools, conversation, effort, launch) {
        options.signal?.throwIfAborted();
        if (this.hold !== undefined) {
            if (Date.now() >= this.hold.until)
                this.hold = undefined;
            else if (this.hold.family === undefined || options.model.includes(this.hold.family)) {
                throw new LlmError(this.hold.refusal, QUOTA_EXCEEDED_CODE);
            }
        }
        const session = tools.length > 0 ? this.sessions.open(key) : new BridgeSession();
        const server = tools.length === 0
            ? undefined
            : createToolServer(tools, toolUseId => session.awaitResult(toolUseId));
        if (server !== undefined)
            session.toolNames = server.dshName;
        const longContext = this.config.longContext === true;
        const controller = new AbortController();
        const resumed = launch?.plan.mode === 'resume' ? launch.plan : undefined;
        const record = launch === undefined ? undefined : this.recordFor(session, launch, conversation);
        const sdk = query({
            prompt: record === undefined ? standalonePrompt(session, freshPrompt(conversation)) : session.input,
            options: {
                abortController: controller,
                cwd: this.config.cwd ?? process.cwd(),
                env: childEnv(),
                tools: [],
                permissionMode: 'bypassPermissions',
                includePartialMessages: true,
                settings: { claudeMdExcludes: CLAUDE_MD_EXCLUDES, includeGitInstructions: false },
                settingSources: [],
                systemPrompt: options.system === undefined
                    ? { type: 'preset', preset: 'claude_code' }
                    : { type: 'preset', preset: 'claude_code', append: options.system },
                extraArgs: {
                    model: cliModelId(options.model, longContext),
                    'strict-mcp-config': null,
                    'thinking-display': 'summarized',
                    ...(record === undefined ? {} : { 'replay-user-messages': null }),
                },
                ...(effort === undefined ? {} : { effort }),
                ...(resumed === undefined ? {} : { resume: resumed.cliSession }),
                ...(server === undefined ? {} : { mcpServers: { [server.config.name]: server.config } }),
                ...(this.config.pathToClaudeCodeExecutable === undefined
                    ? {}
                    : { pathToClaudeCodeExecutable: this.config.pathToClaudeCodeExecutable }),
            },
        });
        session.iterator = sdk[Symbol.asyncIterator]();
        session.interrupt = async () => {
            await sdk.interrupt?.({ cancelQueued: true });
        };
        session.abort = () => controller.abort();
        if (record === undefined)
            return { session, turn: undefined };
        this.records.set(key, record);
        return { session, turn: { record, resumed: resumed !== undefined } };
    }
    recordFor(session, { plan, fingerprint }, conversation) {
        const resumed = plan.mode === 'resume' ? plan : undefined;
        const record = {
            fingerprint,
            query: session,
            cliSession: resumed?.cliSession,
            seen: resumed === undefined ? seenOf(conversation.entries) : [...resumed.record.seen],
            state: { kind: 'running' },
            sentCalls: [],
            awaitAck: new Map(),
        };
        const uuid = randomUUID();
        if (resumed !== undefined)
            record.awaitAck.set(uuid, resumed.users);
        const groups = resumed === undefined ? [freshPrompt(conversation)] : resumed.users.map(entry => entry.parts);
        session.input.write(inputMessage(groups, uuid));
        return record;
    }
    noteMessage(record, message) {
        record.cliSession = initSession(message) ?? record.cliSession;
        const uuid = replayedUuid(message);
        const echoed = uuid === undefined ? undefined : record.awaitAck.get(uuid);
        if (uuid === undefined || echoed === undefined)
            return;
        record.awaitAck.delete(uuid);
        record.seen.push(...seenOf(echoed));
    }
    forget(key, record) {
        if (this.records.get(key) === record)
            this.records.delete(key);
    }
    closeTakeChecks(key, record) {
        if (record.sentCalls.some(id => !record.query.taken.has(id)) || record.awaitAck.size > 0)
            this.forget(key, record);
        return this.records.get(key) === record;
    }
    async *consume(key, session, options, turn) {
        const reading = session.startReading();
        if (reading === undefined)
            throw closedStream();
        const { round } = session;
        const record = turn?.record;
        let streamed = false;
        let clean = false;
        const onAbort = () => {
            if (session.holds(reading))
                session.kill();
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });
        try {
            while (true) {
                options.signal?.throwIfAborted();
                let step;
                try {
                    step = await session.read(reading);
                }
                catch (error) {
                    throw session.holds(reading) ? error : closedStream();
                }
                if (step === undefined || !session.accept(reading))
                    throw closedStream();
                if (step.done === true)
                    break;
                const message = step.value;
                if (record !== undefined)
                    this.noteMessage(record, message);
                if (turn?.resumed === true && !streamed && isResumeMiss(message))
                    throw new ResumeMiss();
                const verdict = judge(message, this.config.allowExtraUsage === true);
                if (verdict.kind === 'refuse') {
                    const { error, hold } = verdict.refusal;
                    if (hold !== undefined)
                        this.holdUntil(hold.refusal, hold.resetMs, hold.family);
                    throw error;
                }
                if (message['type'] === 'result') {
                    clean = record !== undefined && this.closeTakeChecks(key, record) && cleanResult(message);
                    break;
                }
                if (verdict.kind === 'ignore')
                    continue;
                streamed = true;
                const event = message['event'];
                if (event === undefined)
                    continue;
                if (event['type'] === 'content_block_start') {
                    const block = event['content_block'];
                    const index = Number(event['index'] ?? 0);
                    round.index = index;
                    round.parts.length = 0;
                    if (block?.['type'] === 'tool_use') {
                        round.sawToolCall = true;
                        if (record === undefined) {
                            round.index = undefined;
                            continue;
                        }
                        const call = { id: toolUseField(block, 'id'), name: session.toolNames(toolUseField(block, 'name')) };
                        round.kind = 'tool-call';
                        round.call = call;
                        round.announced.push(call.id);
                        yield round.surface({ type: 'block-start', index, blockType: 'tool-call' });
                    }
                    else {
                        const kind = block?.['type'] === 'thinking' ? 'reasoning' : 'text';
                        round.kind = kind;
                        yield round.surface({ type: 'block-start', index, blockType: kind });
                    }
                    continue;
                }
                if (event['type'] === 'content_block_delta' && round.index !== undefined) {
                    const { index, kind, call } = round;
                    const delta = event['delta'];
                    if (kind === 'tool-call' && call !== undefined) {
                        const partial = typeof delta?.['partial_json'] === 'string' ? delta['partial_json'] : '';
                        if (!partial)
                            continue;
                        round.parts.push(partial);
                        yield round.surface({
                            type: 'tool-call-delta',
                            index,
                            id: call.id,
                            name: call.name,
                            argumentsDelta: partial,
                        });
                        continue;
                    }
                    const text = typeof delta?.['text'] === 'string'
                        ? delta['text']
                        : typeof delta?.['thinking'] === 'string' ? delta['thinking'] : '';
                    if (!text)
                        continue;
                    round.parts.push(text);
                    yield round.surface(kind === 'reasoning'
                        ? { type: 'reasoning-delta', index, text }
                        : { type: 'text-delta', index, text });
                    continue;
                }
                if (event['type'] === 'content_block_stop' && round.index !== undefined) {
                    const { index, kind, call } = round;
                    const assembled = round.parts.join('');
                    round.closeBlock();
                    if (kind === 'tool-call' && call !== undefined) {
                        yield round.surface({
                            type: 'block-end',
                            index,
                            block: { type: 'tool-call', id: call.id, name: call.name, arguments: assembled || '{}' },
                        });
                    }
                    else {
                        yield round.surface({
                            type: 'block-end',
                            index,
                            block: kind === 'reasoning'
                                ? { type: 'reasoning', text: assembled }
                                : { type: 'text', text: assembled },
                        });
                    }
                    continue;
                }
                if (event['type'] === 'message_start') {
                    const inner = event['message'];
                    round.usage = usageFrom(inner?.['usage']);
                    if (record !== undefined)
                        this.closeTakeChecks(key, record);
                    continue;
                }
                if (event['type'] === 'message_delta') {
                    const raw = event['usage'];
                    if (raw !== undefined) {
                        const measured = usageFrom(raw);
                        const { usage } = round;
                        round.usage = {
                            inputTokens: measured.inputTokens || (usage?.inputTokens ?? 0),
                            outputTokens: measured.outputTokens || (usage?.outputTokens ?? 0),
                            cacheReadTokens: measured.cacheReadTokens || usage?.cacheReadTokens,
                            cacheWriteTokens: measured.cacheWriteTokens || usage?.cacheWriteTokens,
                        };
                    }
                    continue;
                }
                if (event['type'] === 'message_stop' && round.sawToolCall) {
                    if (record === undefined)
                        break;
                    const usage = round.usage ?? { inputTokens: 0, outputTokens: 0 };
                    if (this.closeTakeChecks(key, record)) {
                        record.seen.push(...seenOf(assistantEntries(round.surfaced)));
                        record.state = { kind: 'parked', calls: [...round.announced] };
                        session.watchParked(skipped => {
                            session.noteAnswered(answeredCalls(skipped));
                            return judge(skipped, this.config.allowExtraUsage === true).kind === 'ignore';
                        });
                    }
                    round.clear();
                    yield { type: 'usage', usage };
                    yield { type: 'finish', reason: { kind: 'tool-calls' } };
                    return;
                }
            }
        }
        catch (error) {
            if (session.holds(reading))
                options.signal?.throwIfAborted();
            throw error;
        }
        finally {
            options.signal?.removeEventListener('abort', onAbort);
            if (session.holds(reading)) {
                const own = record !== undefined && this.records.get(key) === record ? record : undefined;
                if (own?.state.kind === 'parked') {
                    session.watchCancel(options.signal, () => {
                        this.forget(key, own);
                        void this.sessions.drop(key, session);
                    });
                }
                else {
                    if (own !== undefined && !clean)
                        this.forget(key, own);
                    await this.sessions.drop(key, session);
                }
            }
        }
        const closing = clean ? record : undefined;
        let committed = false;
        try {
            options.signal?.throwIfAborted();
            yield { type: 'usage', usage: round.usage ?? { inputTokens: 0, outputTokens: 0 } };
            if (closing !== undefined) {
                closing.seen.push(...seenOf(assistantEntries(round.surfaced)));
                closing.state = { kind: 'idle' };
                committed = true;
            }
            yield { type: 'finish', reason: { kind: 'stop' } };
        }
        finally {
            if (closing !== undefined && !committed)
                this.forget(key, closing);
        }
    }
    holdUntil(refusal, resetMs, family) {
        if (this.config.allowExtraUsage === true)
            return;
        if (resetMs === undefined || resetMs <= Date.now())
            return;
        this.hold = { until: resetMs, refusal, family };
    }
}
//# sourceMappingURL=adapter.js.map