function out = input(varargin)
    %INPUT    Request user input

    % Copyright 2026 The MathWorks, Inc.

    promptString = '';
    if nargin >= 1
        promptString = varargin{1};
    end
    matlabls.internal.CommunicationManager.publish('/matlabls/events/input', struct('promptString', promptString));
    if nargin >= 2
        out = builtin('input', varargin{:});
    elseif nargin == 0
        out = evalin('caller', 'builtin(''input'')');
    else
        codes = double(char(promptString));
        if isempty(codes)
            promptExpr = '''''';
        else
            promptExpr = ['char([', sprintf('%d ', codes), '])'];
        end
        out = evalin('caller', ['builtin(''input'', ', promptExpr, ')']);
    end
end
