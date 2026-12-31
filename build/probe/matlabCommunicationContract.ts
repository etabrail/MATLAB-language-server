// The checker maps this import to the candidate Git revision's declaration file.
import type upstream from 'upstream-manager'
import type local from '../../src/lifecycle/MatlabCommunicationManager'

// Compare argument tuples as well as return values. Ordinary function
// assignability allows a method to ignore arguments added upstream.
type PublicConnection<C> = {
    [K in keyof C]: C[K] extends (...args: infer A) => infer R ? [A, R] : C[K]
}

// The managers use different private state. Project both returned connection
// classes onto their public members, preserving the process handle and null.
type LaunchResult<R> =
    R extends Promise<infer C> ? Promise<PublicConnection<C>> :
        R extends { matlabConnection: infer C }
            ? Omit<R, 'matlabConnection'> & { matlabConnection: PublicConnection<C> }
            : R

// Map the two concrete manager types separately. Comparing two instances
// of the same generic can fall back to ordinary method assignability.
type Signature<T> = T extends (...args: infer A) => infer R ? [A, LaunchResult<R>] : T
type Local = { [K in keyof typeof local]: Signature<typeof local[K]> }
type Candidate = { [K in keyof typeof upstream]: Signature<typeof upstream[K]> }

type Matches<Expected, Actual extends Expected> = Actual
type CheckFork = Matches<Candidate, Local>
type CheckUpstream = Matches<Local, Candidate>
