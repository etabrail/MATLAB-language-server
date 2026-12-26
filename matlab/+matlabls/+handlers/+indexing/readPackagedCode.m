function results = readPackagedCode (filePaths, name)
    % READPACKAGEDCODE Reads the code of App Designer apps (.mlapp) and live scripts (.mlx)
    % which mention an identifier.
    %
    % Both file types store their code inside a zip package.
    %
    % Returns a 1xN cell array of structs with fields:
    %   filePath  - char path
    %   code      - char code (only when it mentions the identifier)
    %   errorInfo - char message (only when the code could not be read)

    % Copyright 2026 The MathWorks, Inc.

    filePaths = cellstr(filePaths);
    mention = ['(?<![A-Za-z0-9_])' char(name) '(?![A-Za-z0-9_])'];

    results = cell(1, numel(filePaths));
    for idx = 1:numel(filePaths)
        entry = struct('filePath', filePaths{idx});
        try
            code = matlab.internal.getCode(filePaths{idx});
            if ~isempty(regexp(code, mention, 'once'))
                entry.code = code;
            end
        catch ME
            entry.errorInfo = char(ME.message);
        end
        results{idx} = entry;
    end
end
