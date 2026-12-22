/**
 * Stands in for `@forge/react` in tests. The real package loads `@forge/bridge`, which refuses to
 * start outside an Atlassian product. UI Kit components are only names ("Text" is the string
 * 'Text'), so this stub exports the same names and renders exactly what the real ones would.
 * Add a name here when a screen starts using a new component.
 */
export const Box = 'Box';
export const Button = 'Button';
export const DatePicker = 'DatePicker';
export const DynamicTable = 'DynamicTable';
export const EmptyState = 'EmptyState';
export const Frame = 'Frame';
export const ErrorMessage = 'ErrorMessage';
export const Form = 'Form';
export const FormFooter = 'FormFooter';
export const Heading = 'Heading';
export const HelperMessage = 'HelperMessage';
export const Inline = 'Inline';
export const Label = 'Label';
export const LineChart = 'LineChart';
export const Lozenge = 'Lozenge';
export const Modal = 'Modal';
export const ModalBody = 'ModalBody';
export const ModalFooter = 'ModalFooter';
export const ModalTransition = 'ModalTransition';
export const ProgressBar = 'ProgressBar';
export const SectionMessage = 'SectionMessage';
export const SectionMessageAction = 'SectionMessageAction';
export const Select = 'Select';
export const Spinner = 'Spinner';
export const Stack = 'Stack';
export const Tab = 'Tab';
export const TabList = 'TabList';
export const TabPanel = 'TabPanel';
export const Tabs = 'Tabs';
export const Text = 'Text';
export const TextArea = 'TextArea';
export const Textfield = 'Textfield';

/** `xcss` only checks styles at build time; the stub hands the style back. */
export const xcss = <T>(style: T): T => style;

export default { render: () => undefined };
