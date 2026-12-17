function result = getRenameEnvironmentInfo ()
    % GETRENAMEENVIRONMENTINFO Returns MATLAB session identifier constraints
    % and release-aware precedence metadata for Wave 6 cross-file rename validation.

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

        releaseStr = '';
        isR2019bOrLater = true;
        isR2026aOrLater = false;
        try
            if exist('matlabRelease', 'file') > 0 || exist('matlabRelease', 'builtin') > 0
                relInfo = matlabRelease();
                releaseStr = char(relInfo.Release);
            else
                v = ver('matlab');
                if ~isempty(v)
                    releaseStr = char(v(1).Release);
                    releaseStr = strrep(strrep(releaseStr, '(', ''), ')', '');
                end
            end
        catch
            releaseStr = '';
        end

        try
            if exist('isMATLABReleaseOlderThan', 'file') > 0 || exist('isMATLABReleaseOlderThan', 'builtin') > 0
                isR2019bOrLater = ~logical(isMATLABReleaseOlderThan('R2019b'));
                isR2026aOrLater = ~logical(isMATLABReleaseOlderThan('R2026a'));
            elseif ~isempty(releaseStr)
                tokens = regexp(releaseStr, '^R(\d{4})([ab])$', 'tokens', 'once');
                if ~isempty(tokens)
                    yr = str2double(tokens{1});
                    isR2019bOrLater = (yr > 2019) || (yr == 2019 && strcmpi(tokens{2}, 'b'));
                    isR2026aOrLater = (yr >= 2026);
                end
            end
        catch
            isR2019bOrLater = true;
            isR2026aOrLater = false;
        end

        result = struct( ...
            'status', 'ok', ...
            'namelengthmax', maxLen, ...
            'keywords', {keywords}, ...
            'matlabRelease', releaseStr, ...
            'isR2019bOrLater', logical(isR2019bOrLater), ...
            'isR2026aOrLater', logical(isR2026aOrLater) ...
        );
    catch ME
        result = struct( ...
            'status', 'error', ...
            'errorInfo', char(ME.message) ...
        );
    end
end
