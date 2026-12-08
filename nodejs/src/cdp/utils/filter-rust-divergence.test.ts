import { HOG_FILTERS_EXAMPLES } from '../_tests/examples'
import { createHogExecutionGlobals } from '../_tests/fixtures'
import { RustFilterTrace, requireHogvmNodeModule } from '../hog-transformations/rust-vm'
import { NodeTrace, findDivergence, traceOnNode } from './filter-rust-divergence'
import { convertToHogFunctionFilterGlobal } from './hog-function-filtering'

// Generous, so a slow runner cannot cut a trace short. The production deadline is the default.
const TEST_TRACE_TIMEOUT_MS = 10_000

describe('filter-rust-divergence', () => {
    const addon = requireHogvmNodeModule()!
    const globals = convertToHogFunctionFilterGlobal(
        createHogExecutionGlobals({
            event: {
                uuid: 'uuid',
                event: '$autocapture',
                elements_chain: 'a.btn:href="/reload"text="Reload the page"attr_id="cta"',
                distinct_id: 'distinct_id',
                url: 'http://localhost:8000/events/1',
                properties: { $current_url: 'https://example.com/private-path', $browser: 'Chrome' },
                timestamp: '2025-01-01T00:00:00.000Z',
            },
        })
    )

    const traceBoth = (bytecode: unknown[]) => {
        const handle = addon.registerProgram!(bytecode)
        try {
            const node = traceOnNode(bytecode, globals, TEST_TRACE_TIMEOUT_MS)
            const rust = addon.traceFilter!(handle, globals, { timeoutMs: TEST_TRACE_TIMEOUT_MS })
            return { node, rust, divergence: findDivergence(node, rust) }
        } finally {
            addon.releaseProgram!(handle)
        }
    }

    // These fail on the Node VM too, which then returns no trace to compare.
    const agreeing: [string, unknown[]][] = Object.entries(HOG_FILTERS_EXAMPLES)
        .filter(
            ([name, { filters }]) =>
                Array.isArray(filters?.bytecode) &&
                filters.bytecode[0] === '_H' &&
                !name.startsWith('broken_filters') &&
                !['filters_never_finish', 'filters_bad_event_json'].includes(name)
        )
        .map(([name, { filters }]) => [name, filters!.bytecode!])
    agreeing.push([
        '2 * 3 == 6, whose opcode 8 is MULT in Rust and MULTIPLY in Node',
        ['_H', 1, 33, 2, 33, 3, 8, 33, 6, 11, 38],
    ])

    it.each(agreeing)('both VMs trace %s instruction for instruction', (_name, bytecode) => {
        const { node, rust, divergence } = traceBoth(bytecode)

        expect(rust.stop).toBe('finished')
        expect(node.finished).toBe(true)
        expect(node.steps.length).toBeGreaterThan(0)
        expect(divergence.commonSteps).toBe(node.steps.length)
        expect(divergence.commonSteps).toBe(rust.steps.length)
    })

    it('points at the STL call the Rust VM failed on, with types and no values', () => {
        const { divergence } = traceBoth(HOG_FILTERS_EXAMPLES.filters_bad_event_json.filters!.bytecode!)

        expect(divergence).toMatchObject({
            at: 'jsonParse',
            op: '2/CALL_GLOBAL',
            node: { resultType: 'Null' },
            rust: { operands: ['Null'] },
        })
        expect(JSON.stringify(divergence)).not.toMatch(/example\.com|Chrome|reload/i)
    })

    const nameEqualsOps = ['32/STRING', '32/STRING', '1/GET_GLOBAL', '11/EQ', '38/RETURN']
    const nodeTrace = (length: number, finished = true): NodeTrace => ({
        steps: nameEqualsOps.slice(0, length).map((op, i) => ({ chunk: 'root', ip: 2 * i + 2, op })),
        finished,
        resultType: finished ? 'Boolean' : undefined,
    })
    const rustTrace = (length: number, stop: RustFilterTrace['stop']): RustFilterTrace => ({
        steps: nameEqualsOps.slice(0, length).map((op, i) => ({ chunk: 'root', ip: 2 * i + 2, op, operands: [] })),
        stop,
    })

    it.each<[string, NodeTrace, RustFilterTrace, { at: string; op?: string }]>([
        [
            'both VMs run the same path to different results',
            nodeTrace(5),
            rustTrace(5, 'finished'),
            {
                at: 'same_path',
                op: '11/EQ',
            },
        ],
        ['Rust fails on the last instruction both VMs ran', nodeTrace(5), rustTrace(5, 'error'), { at: 'RETURN' }],
        [
            'the Node replay ran out of time first',
            nodeTrace(3, false),
            rustTrace(5, 'finished'),
            {
                at: 'trace_timeout',
            },
        ],
        [
            'the Rust trace hit its step cap first',
            nodeTrace(5),
            rustTrace(3, 'trace_limit'),
            {
                at: 'trace_incomplete',
            },
        ],
    ])('labels a divergence where %s', (_case, node, rust, expected) => {
        expect(findDivergence(node, rust)).toMatchObject(expected)
    })
})
