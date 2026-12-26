function out = input(varargin)
    %INPUT    Request user input

    % Copyright 2026 The MathWorks, Inc.

    promptString = '';
    if nargin >= 1
        promptString = varargin{1};
    end
    matlabls.internal.CommunicationManager.publish('/matlabls/events/input', struct('promptString', promptString));
    out = builtin('input', varargin{:});
end
