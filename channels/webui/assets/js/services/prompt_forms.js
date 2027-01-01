let pfGraphemeSegmenter = null;

let pfDraftCache = {};

function pfClearDraft(id) {
    delete pfDraftCache[id];
}

function pfOptParts(opt) {
    if (typeof Intl !== 'undefined' && Intl.Segmenter) {
        if (!pfGraphemeSegmenter) pfGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
        const first = pfGraphemeSegmenter.segment(opt)[Symbol.iterator]().next().value?.segment ?? '';
        if (/^\p{Extended_Pictographic}/u.test(first)) return { emoji: first, text: opt.slice(first.length).trimStart() };
    }
    const match = opt.match(/^(\S+)\s+([\s\S]*)$/);
    if (match && !/[\p{L}\p{N}]/u.test(match[1])) return { emoji: match[1], text: match[2] };
    return { emoji: '', text: opt };
}

function coerceFieldValue(field, value) {
    if (field.type === 'number') {
        if (value === '' || value === null || value === undefined) return null;
        const n = Number(value);
        return Number.isNaN(n) ? value : n;
    }
    if (field.type === 'slider') {
        if (value === '' || value === null || value === undefined) return field.min ?? 0;
        return Number(value);
    }
    if (field.type === 'multiselect') {
        if (Array.isArray(value)) return value;
        return value ? [value] : [];
    }
    if (value === undefined || value === null) return '';
    return value;
}

function fieldMissing(field, value) {
    if (!field.required) return false;
    if (field.type === 'checkbox') return !value;
    if (field.type === 'multiselect') return !Array.isArray(value) || value.length === 0;
    return value === '' || value === null || value === undefined;
}

function promptForm() {
    return {
        promptId: null,
        stepIndex: 0,
        maxSeen: 0,
        slide: 'fwd',
        answers: [{ choice: null, custom: '', customs: {}, values: {} }],
        expandedReview: {},
        reviewOverflow: {},

        get prompt() {
            return this.$store.stream.pendingWizard;
        },

        init() {
            this.$watch('stepIndex', () => this.saveDraft());
            this.$watch('answers', () => this.saveDraft());
        },

        saveDraft() {
            if (!this.promptId) return;
            const ids = Object.keys(pfDraftCache);
            if (ids.length >= 12 && !(this.promptId in pfDraftCache)) delete pfDraftCache[ids[0]];
            pfDraftCache[this.promptId] = {
                stepIndex: this.stepIndex,
                maxSeen: this.maxSeen,
                answers: this.answers
            };
        },

        get steps() {
            const p = this.prompt;
            if (!p) return [];
            if (p.steps) return p.steps;
            return [{ title: null, question: null, fields: p.fields ?? [] }];
        },

        get isMulti() { return this.steps.length > 1 },

        get step() { return this.steps[this.stepIndex] },

        get atReview() { return this.isMulti && this.stepIndex >= this.steps.length },

        get useRail() { return this.isMulti && this.steps.length >= 5 },

        get showBreadcrumb() { return this.isMulti && this.steps.length < 5 },

        get primaryLabel() {
            if (this.atReview) return 'Finish';
            if (!this.isMulti) return 'Submit';
            if (this.stepIndex === this.steps.length - 1) return 'Review';
            return 'Next';
        },

        plainTitle() {
            const title = (this.prompt?.title ?? '')
                .replace(/[#*`>_~]/g, '')
                .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
                .replace(/\s+/g, ' ')
                .trim();
            return title.length > 80 ? title.slice(0, 80) + '..' : (title || 'Please answer');
        },

        stepName(index) {
            const step = this.steps[index];
            return (step && step.title) ? step.title : ('Step ' + (index + 1));
        },

        reset() {
            const p = this.prompt;
            if (!p) return;

            this.promptId = p.id;
            this.slide = 'fwd';
            this.expandedReview = {};
            this.reviewOverflow = {};

            const cached = pfDraftCache[p.id];
            if (cached && Array.isArray(cached.answers) && cached.answers.length === this.steps.length) {
                this.answers = cached.answers;
                this.stepIndex = Math.min(Math.max(cached.stepIndex ?? 0, 0), this.steps.length);
                this.maxSeen = cached.maxSeen ?? 0;
                return;
            }

            this.stepIndex = 0;
            this.maxSeen = 0;
            this.answers = this.steps.map(step => {
                const entry = { choice: null, custom: '', customs: {}, values: {} };
                for (const field of step.fields ?? []) {
                    if (field.type === 'checkbox') entry.values[field.name] = field.default === true;
                    else if (field.type === 'slider') entry.values[field.name] = field.default ?? field.min ?? 0;
                    else if (field.type === 'multiselect') entry.values[field.name] = Array.isArray(field.default) ? field.default.slice() : (field.default ? [field.default] : []);
                    else entry.values[field.name] = field.default ?? '';
                }
                return entry;
            });
        },

        choiceValue(step, answer) {
            const options = step?.options ?? [];
            if (options.length === 0 || answer?.choice === null || answer?.choice === undefined) return null;
            return answer.choice === options.length ? String(answer.custom ?? '') : options[answer.choice];
        },

        fieldValue(field, answer) {
            const v = answer.values[field.name];
            const typed = String((answer.customs ?? {})[field.name] ?? '');
            if (v === '__custom__') return typed;
            if (field.type === 'multiselect') {
                const list = (Array.isArray(v) ? v : (v ? [v] : [])).map(x => x === '__custom__' ? typed : x);
                return [...new Set(list.filter(x => x !== ''))];
            }
            return coerceFieldValue(field, v);
        },

        stepValidAt(index) {
            const step = this.steps[index];
            const answer = this.answers[index];
            if (!step || !answer) return false;
            const options = step.options ?? [];
            if (options.length > 0 && (answer.choice === null || (answer.choice === options.length && !String(answer.custom ?? '').trim()))) return false;
            return (step.fields ?? []).every(f => !fieldMissing(f, this.fieldValue(f, answer)));
        },

        stepDoneAt(index) {
            return index < this.stepIndex;
        },

        allValid() {
            return this.steps.every((step, i) => this.stepValidAt(i));
        },

        canJumpTo(index) {
            if (index === this.stepIndex || !this.answers[index] && index !== this.steps.length) return false;
            if (index < this.stepIndex) return true;
            if (!this.stepValidAt(this.stepIndex)) return false;
            if (index === this.steps.length) return this.allValid();
            return index <= this.maxSeen || index === this.stepIndex + 1;
        },

        missingCount() {
            if (!this.prompt || this.isMulti) return 0;
            const answer = this.answers[0];
            return (this.steps[0]?.fields ?? []).filter(f => fieldMissing(f, answer ? this.fieldValue(f, answer) : undefined)).length;
        },

        primaryEnabled() {
            if (this.atReview) return this.allValid();
            if (!this.isMulti) return this.missingCount() === 0;
            return this.stepValidAt(this.stepIndex);
        },

        pick(index) {
            this.answers[this.stepIndex].choice = index;
        },

        jumpTo(index) {
            if (!this.canJumpTo(index)) return;
            this.slide = index > this.stepIndex ? 'fwd' : 'back';
            this.stepIndex = index;
            if (index > this.maxSeen) this.maxSeen = index;
            this.collapseReview();
        },

        advance() {
            if (!this.isMulti) {
                if (this.missingCount() === 0) this.submit();
                return;
            }

            if (!this.stepValidAt(this.stepIndex)) return;

            const forward = this.stepIndex + 1;
            if (forward > this.steps.length) return;
            if (forward === this.steps.length && !this.allValid()) return;

            this.slide = 'fwd';
            this.stepIndex = forward;
            if (forward > this.maxSeen) this.maxSeen = forward;
        },

        back() {
            if (this.stepIndex === 0) return;
            this.slide = 'back';
            this.stepIndex--;
        },

        summaryFor(index) {
            const lines = this.reviewLines(index);
            return lines.map(l => (l.label ? l.label + ': ' : '') + l.value).join(' · ');
        },

        isReviewExpanded(step, line) {
            return this.expandedReview[step + ':' + line] === true;
        },

        toggleReviewExpanded(step, line) {
            const key = step + ':' + line;
            this.expandedReview[key] = !this.expandedReview[key];
        },

        setReviewOverflow(key, value) {
            if (this.reviewOverflow[key] !== value) this.reviewOverflow[key] = value;
        },

        collapseReview() {
            this.expandedReview = {};
        },

        reviewLines(index) {
            const step = this.steps[index];
            const answer = this.answers[index];
            if (!step || !answer) return [];

            const lines = [];
            const chosen = this.choiceValue(step, answer);
            if (chosen) lines.push({ label: '', value: chosen });

            for (const f of step.fields ?? []) {
                const v = this.fieldValue(f, answer);
                const label = f.label || f.name;
                if (f.type === 'checkbox') { if (v) lines.push({ label: '', value: label }); continue; }
                if (Array.isArray(v)) { if (v.length) lines.push({ label, value: v.join(', ') }); continue; }
                if (v === '' || v === null || v === undefined) continue;
                lines.push({ label, value: String(v) });
            }
            return lines;
        },

        stepResult(step, answer) {
            const entry = {};
            const chosen = this.choiceValue(step, answer);
            if (chosen !== null) entry.choice = chosen;
            for (const field of step.fields ?? []) entry[field.name] = this.fieldValue(field, answer);
            return entry;
        },

        submit() {
            const p = this.prompt;
            if (!p) return;

            let result;
            if (!this.isMulti) {
                result = this.stepResult(this.steps[0], this.answers[0]);
            } else {
                result = {};
                this.steps.forEach((step, i) => {
                    result[step.title ?? ('Step ' + (i + 1))] = this.stepResult(step, this.answers[i]);
                });
            }
            this.send(result);
        },

        cancel() {
            this.send({ cancelled: true });
        },

        send(answer) {
            const p = this.prompt;
            if (!p) return;

            simpleSocketSend({ type: 'ask_answer', id: p.id, answer });
            pfClearDraft(p.id);
            this.$store.stream.pendingWizard = null;
        },

        handleKey(event) {
            const tag = event.target?.tagName ?? '';

            if (event.key >= '1' && event.key <= '9') {
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
                const options = this.step?.options ?? [];
                const index = Number(event.key) - 1;
                if (index < options.length) {
                    this.pick(index);
                    event.preventDefault();
                }
                return;
            }

            if (event.key === 'Enter') {
                if (tag === 'TEXTAREA' || tag === 'BUTTON') return;
                if (!this.primaryEnabled()) return;
                event.preventDefault();
                this.atReview ? this.submit() : this.advance();
            }
        }
    }
}
