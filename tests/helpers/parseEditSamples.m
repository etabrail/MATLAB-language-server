function parseEditSamples()
    % Parse each version independently with the MATLAB document handler.
    % Copyright 2026 The MathWorks, Inc.
    folder = getenv('MATLABLS_EDIT_SAMPLES');
    samples = jsondecode(fileread(fullfile(folder, 'edits.json')));
    file = fullfile(tempdir, '+example', 'trial.m');
    results = cell(size(samples));
    for k = 1:numel(samples)
        data = matlabls.handlers.indexing.parseInfoFromDocument(samples{k}, file, 0);
        if isfield(data, 'timeToIndex')
            data = rmfield(data, 'timeToIndex');
        end
        results{k} = data;
    end
    fid = fopen(fullfile(folder, 'results.json'), 'w', 'n', 'UTF-8');
    cleanup = onCleanup(@() fclose(fid));
    fprintf(fid, '%s', jsonencode(results));
end
