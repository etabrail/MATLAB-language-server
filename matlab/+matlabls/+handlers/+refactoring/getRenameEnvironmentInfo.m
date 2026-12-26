function result = getRenameEnvironmentInfo ()
    % GETRENAMEENVIRONMENTINFO Returns MATLAB session identifier constraints
    % and the MATLAB release for cross-file rename validation.

    % Copyright 2026 The MathWorks, Inc.

    try
        maxLen = double(namelengthmax);
        kwRaw = iskeyword();
        if iscell(kwRaw)
            keywords = cellfun(@char, kwRaw(:)', 'UniformOutput', false);
        elseif isstring(kwRaw)
            keywords = cellstr(kwRaw(:)');
        elseif ischar(kwRaw)
            keywords = {kwRaw};
        else
            keywords = {};
        end

        releaseInfo = matlabRelease;

        result = struct( ...
            'status', 'ok', ...
            'namelengthmax', maxLen, ...
            'keywords', {keywords}, ...
            'matlabRelease', char(releaseInfo.Release) ...
        );
    catch ME
        result = struct( ...
            'status', 'error', ...
            'errorInfo', char(ME.message) ...
        );
    end
end
