function parseInfoFromFolder (folders, analysisLimit, responseChannel)
    % PARSEINFOFROMFOLDER Sequentially parses MATLAB files in the provided folders
    % and publishes per-file status messages plus a guaranteed terminal completion message.
    %
    % Uses sequential MVM execution via parseInfoFromFiles (never backgroundPool).

    % Copyright 2025 - 2026 The MathWorks, Inc.

    try
        filesToParse = getAllMFilesToParse(folders);
        results = matlabls.handlers.indexing.parseInfoFromFiles(filesToParse, analysisLimit);

        for idx = 1:numel(results)
            msg = results{idx};
            msg.isDone = false;
            matlabls.internal.CommunicationManager.publish(responseChannel, msg);
        end

        doneMsg = struct('isDone', true, 'filePath', '', 'status', 'done');
        matlabls.internal.CommunicationManager.publish(responseChannel, doneMsg);
    catch ME
        doneMsg = struct('isDone', true, 'filePath', '', 'status', 'error', 'fatalError', char(ME.message));
        matlabls.internal.CommunicationManager.publish(responseChannel, doneMsg);
    end
end

function filesToParse = getAllMFilesToParse (folders)
    % Gathers a list of all M files within the given folders

    filesToParse = strings(0, 1);
    if ischar(folders)
        folders = {folders};
    elseif isstring(folders)
        folders = cellstr(folders);
    end

    for n = 1:numel(folders)
        folderPath = char(folders{n});
        fileListing = dir(fullfile(folderPath, '**', '*.m'));
        if ~isempty(fileListing)
            fileListing = fileListing(~[fileListing.isdir]);
        end
        fileNames = strings(numel(fileListing), 1);
        for m = 1:numel(fileListing)
            fileNames(m) = fullfile(fileListing(m).folder, fileListing(m).name);
        end
        filesToParse = [filesToParse; fileNames]; %#ok<AGROW>
    end
end
