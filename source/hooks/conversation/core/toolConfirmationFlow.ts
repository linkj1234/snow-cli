import type {ToolCall} from '../../../utils/execution/toolExecutor.js';
import type {ConfirmationResult} from '../../../ui/components/tools/ToolConfirmation.js';
import type {Message} from '../../../ui/components/chat/MessageList.js';
import {filterToolsBySensitivity} from '../../../utils/execution/yoloPermissionChecker.js';
import {handleToolRejection} from './toolRejectionHandler.js';
import {logger} from '../../../utils/core/logger.js';

const log = logger.child('hooks:toolConfirmationFlow');

export type ToolConfirmationFlowOptions = {
	receivedToolCalls: ToolCall[];
	isToolAutoApproved: (toolName: string) => boolean;
	sessionApprovedTools: Set<string>;
	yoloMode: boolean;
	requestToolConfirmation: (
		toolCall: ToolCall,
		batchToolNames?: string,
		allTools?: ToolCall[],
	) => Promise<ConfirmationResult>;
	addMultipleToAlwaysApproved: (toolNames: string[]) => void;
	conversationMessages: any[];
	accumulatedUsage: any;
	saveMessage: (message: any) => Promise<void>;
	setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
	setIsStreaming?: (isStreaming: boolean) => void;
	freeEncoder: () => void;
	abortSignal?: AbortSignal;
};

export type ToolConfirmationFlowResult =
	| {type: 'approved'; approvedTools: ToolCall[]}
	| {type: 'rejected'; shouldContinue: boolean; accumulatedUsage: any};

async function notifyAndRequestConfirmation(
	tools: ToolCall[],
	requestToolConfirmation: ToolConfirmationFlowOptions['requestToolConfirmation'],
	abortSignal?: AbortSignal,
): Promise<ConfirmationResult> {
	const firstTool = tools[0]!;
	const allTools = tools.length > 1 ? tools : undefined;

	// Check abort before showing confirmation
	if (abortSignal?.aborted) {
		return 'reject';
	}

	// Race between confirmation and abort signal
	return Promise.race([
		requestToolConfirmation(firstTool, undefined, allTools),
		new Promise<never>((_, reject) => {
			if (abortSignal) {
				const onAbort = () => reject(new Error('Tool confirmation aborted'));
				if (abortSignal.aborted) {
					onAbort();
				} else {
					abortSignal.addEventListener('abort', onAbort, {once: true});
				}
			}
		}),
	]).catch(error => {
		if (error.message === 'Tool confirmation aborted') {
			return 'reject';
		}
		throw error;
	});
}

function isRejection(confirmation: ConfirmationResult): boolean {
	return (
		confirmation === 'reject' ||
		(typeof confirmation === 'object' &&
			confirmation.type === 'reject_with_reply')
	);
}

/**
 * 解析 terminal-execute 的目录级授权基准信息。
 *
 * 返回 null 表示该工具不是 terminal-execute 或参数不可解析。
 */
async function resolveTerminalTargetContext(toolCall: ToolCall): Promise<{
	command: string;
	executionDirectory: string;
} | null> {
	if (toolCall.function.name !== 'terminal-execute') {
		return null;
	}

	try {
		const {extractCommandContext} = await import(
			'../../../utils/execution/sensitiveCommandDirectoryGrants.js'
		);

		return extractCommandContext(JSON.parse(toolCall.function.arguments));
	} catch {
		return null;
	}
}

/**
 * 判断一条敏感命令是否已被「目录级授权」完全覆盖。
 *
 * 授权以 `.snow/permissions.json` 为准（配置位置固定为当前项目目录），
 * 而命令中的相对路径按命令自身的工作目录解析。
 */
async function isSensitiveCommandGrantedByDirectory(
	toolCall: ToolCall,
): Promise<boolean> {
	const context = await resolveTerminalTargetContext(toolCall);
	if (!context) {
		return false;
	}

	const {isSensitiveCommandGrantedForDirectory} = await import(
		'../../../utils/execution/sensitiveCommandDirectoryGrants.js'
	);

	return isSensitiveCommandGrantedForDirectory(
		context.command,
		context.executionDirectory,
		// 配置位置：项目根目录（与 ChatScreen 的 workingDirectory 保持一致）
		process.cwd(),
	);
}

/**
 * 把本批次工具的目标目录写入目录级授权表。
 *
 * 只处理能静态解析出明确目标目录的敏感命令；无法解析的命令保持原有确认行为，
 * 不会因为用户点了「此目录下不再询问」而放过其它路径。
 */
async function persistDirectoryGrantsForTools(
	tools: ToolCall[],
): Promise<void> {
	const {grantSensitiveCommandTargetDirectories} = await import(
		'../../../utils/execution/sensitiveCommandDirectoryGrants.js'
	);

	// 配置始终落在项目根目录的 .snow 下
	const configDirectory = process.cwd();

	for (const toolCall of tools) {
		const context = await resolveTerminalTargetContext(toolCall);
		if (!context) {
			continue;
		}

		const granted = grantSensitiveCommandTargetDirectories(
			context.command,
			context.executionDirectory,
			configDirectory,
		);

		if (granted.length === 0) {
			continue;
		}

		log.debug('Persisted sensitive command directory grant', {
			command: context.command,
			directories: granted,
		});
	}
}

/**
 * Classify tool calls into auto-approved and needs-confirmation buckets,
 * then resolve confirmation with the user (or auto-approve in YOLO mode).
 */
export async function resolveToolConfirmations(
	options: ToolConfirmationFlowOptions,
): Promise<ToolConfirmationFlowResult> {
	const {
		receivedToolCalls,
		isToolAutoApproved,
		sessionApprovedTools,
		yoloMode,
		requestToolConfirmation,
		addMultipleToAlwaysApproved,
		abortSignal,
	} = options;

	// Check abort at the start
	if (abortSignal?.aborted) {
		return {
			type: 'rejected',
			shouldContinue: false,
			accumulatedUsage: options.accumulatedUsage,
		};
	}

	// Classify each tool call
	const toolsNeedingConfirmation: ToolCall[] = [];
	const autoApprovedTools: ToolCall[] = [];

	for (const toolCall of receivedToolCalls) {
		const isApproved =
			isToolAutoApproved(toolCall.function.name) ||
			sessionApprovedTools.has(toolCall.function.name);

		let isSensitiveCommand = false;
		// 是否因「目录级授权」而免于确认：这类命令等同于用户已批准
		let directoryGranted = false;
		if (toolCall.function.name === 'terminal-execute') {
			try {
				const args = JSON.parse(toolCall.function.arguments);
				const {isSensitiveCommand: checkSensitiveCommand} = await import(
					'../../../utils/execution/sensitiveCommandManager.js'
				).then(m => ({isSensitiveCommand: m.isSensitiveCommand}));
				const sensitiveCheck = checkSensitiveCommand(args.command);
				isSensitiveCommand = sensitiveCheck.isSensitive;

				// 命中敏感规则后，再检查是否已被「目录级授权」覆盖：
				// 覆盖时视为已批准，不再重复弹窗。
				if (
					isSensitiveCommand &&
					(await isSensitiveCommandGrantedByDirectory(toolCall))
				) {
					log.debug(
						'Sensitive command already granted for its target directory',
						{toolCallId: toolCall.id, command: args.command},
					);
					isSensitiveCommand = false;
					directoryGranted = true;
				}
			} catch (e) {
				log.debug('Failed to evaluate sensitive command status for tool call', {
					toolCallId: toolCall.id,
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}

		if (isSensitiveCommand) {
			toolsNeedingConfirmation.push(toolCall);
		} else if (directoryGranted || isApproved) {
			// 目录级授权与「此工具不再询问」等价，直接放行
			autoApprovedTools.push(toolCall);
		} else {
			toolsNeedingConfirmation.push(toolCall);
		}
	}

	const approvedTools: ToolCall[] = [...autoApprovedTools];

	// YOLO mode: auto-approve non-sensitive, confirm sensitive only
	if (yoloMode) {
		const {sensitiveTools, nonSensitiveTools} = await filterToolsBySensitivity(
			toolsNeedingConfirmation,
			yoloMode,
		);

		approvedTools.push(...nonSensitiveTools);

		if (sensitiveTools.length > 0) {
			const confirmation = await notifyAndRequestConfirmation(
				sensitiveTools,
				requestToolConfirmation,
				abortSignal,
			);

			if (isRejection(confirmation)) {
				const result = await handleToolRejection({
					confirmation,
					toolsNeedingConfirmation: sensitiveTools,
					autoApprovedTools,
					nonSensitiveTools,
					conversationMessages: options.conversationMessages,
					accumulatedUsage: options.accumulatedUsage,
					saveMessage: options.saveMessage,
					setMessages: options.setMessages,
					setIsStreaming: options.setIsStreaming,
					freeEncoder: options.freeEncoder,
				});
				return {
					type: 'rejected',
					shouldContinue: result.shouldContinue,
					accumulatedUsage: result.accumulatedUsage,
				};
			}

			// 「该目录下不再询问」在 YOLO 分支同样需要写入授权
			if (confirmation === 'approve_directory_always') {
				await persistDirectoryGrantsForTools(sensitiveTools);
			}

			approvedTools.push(...sensitiveTools);
		}
	} else if (toolsNeedingConfirmation.length > 0) {
		const confirmation = await notifyAndRequestConfirmation(
			toolsNeedingConfirmation,
			requestToolConfirmation,
			abortSignal,
		);

		if (isRejection(confirmation)) {
			const result = await handleToolRejection({
				confirmation,
				toolsNeedingConfirmation,
				autoApprovedTools,
				conversationMessages: options.conversationMessages,
				accumulatedUsage: options.accumulatedUsage,
				saveMessage: options.saveMessage,
				setMessages: options.setMessages,
				setIsStreaming: options.setIsStreaming,
				freeEncoder: options.freeEncoder,
			});
			return {
				type: 'rejected',
				shouldContinue: result.shouldContinue,
				accumulatedUsage: result.accumulatedUsage,
			};
		}

		// 「该目录下不再询问」：只为能静态解析出目标目录的敏感命令写入授权
		if (confirmation === 'approve_directory_always') {
			await persistDirectoryGrantsForTools(toolsNeedingConfirmation);
		}

		if (confirmation === 'approve_always') {
			const toolNamesToAdd = toolsNeedingConfirmation.map(t => t.function.name);
			addMultipleToAlwaysApproved(toolNamesToAdd);
			toolNamesToAdd.forEach(name => sessionApprovedTools.add(name));
		}

		approvedTools.push(...toolsNeedingConfirmation);
	}

	return {type: 'approved', approvedTools};
}
