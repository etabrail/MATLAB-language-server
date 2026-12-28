function codeData = parseInfoFromDocument (code, filePath, analysisLimit, replyId)
    % PARSEINFOFROMDOCUMENT Parses the given MATLAB code and extracts information about
    % variables, functions, etc.

    % Copyright 2025 - 2026 The MathWorks, Inc.

    codeData = matlabls.internal.computeCodeData(code, filePath, analysisLimit);
    if nargin == 4
        % Send the same parse before the MVM delivers its regular response.
        try
            bytes = unicode2native(jsonencode(forJson(codeData)), 'UTF-8');
            pipe = java.io.RandomAccessFile(['\\.\pipe\matlabls-index-' replyId], 'rw');
            cleanup = onCleanup(@() pipe.close());
            pipe.write(typecast(bytes, 'int8'));
        catch
            % The caller can still use the regular response.
        end
    end
end

function data = forJson(data)
    % MdaParser preserves MATLAB string arrays, including scalar strings.
    % jsonencode turns a scalar string into a single text value.
    if isfield(data, 'errorInfo')
        return
    end
    if isstring(data.package)
        data.package = cellstr(data.package);
    end
    for k = 1:numel(data.sections)
        if isstring(data.sections{k}.name)
            data.sections{k}.name = cellstr(data.sections{k}.name);
        end
    end
end
